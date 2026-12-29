# 04 — Lessons（教训/习得规则）实现规格

> 依据 KiroCrew 0.19.0 源码（`KiroCrew/src/kiro_crew/`）逐文件转录。所有行号引用格式 `文件:行`，相对 `src/kiro_crew/`。

---

## 1. 存储形态

### 1.1 主存储：`lesson.*` 语义条目（SQLite `semantic_memory`）

- lesson 是 `semantic_memory` 视图中 `key LIKE 'lesson.%'` 的一行，**不是独立表**。crew lineage 下物理表为 `memory_items`（`kind` ∈ directive/fact/episode），lesson 的 kind 恒为 `directive`（`memory_schema.py:314-319`，`kind_for_key`）；`semantic_memory` 是只读视图：`SELECT key, value_json, confidence, source, created_at, updated_at, is_deleted, embedding FROM memory_items WHERE kind IN (...)`（`memory_schema.py:285-288`）。
- 行级字段（忠实转录，`memory_schema.py:245-268`）：
  - `key TEXT`（UNIQUE）— `lesson.<md5>`；
  - `value_json TEXT` — lesson 值（见 1.3）；
  - `confidence REAL`、`source TEXT`（`user_explicit` / `consolidation` / `agent_learn_add` / `slack_member_tip` / `import` / `migration`…）、`created_at/updated_at TEXT`、`is_deleted INTEGER`（墓碑删除）、`embedding BLOB`（float32 数组；写路径按 rule 文本嵌入）。
  - crew 表额外有 `scope`（`repo_scope` 的索引投影，仅索引非真源，`lesson_write.py:688-698`）、`session_key`、`conversation_id`、`tags`、`importance`、`surface`、`crew`、`derived_from`、`last_accessed_at`、`text`（= value_json 同串）。
- 读路径统一走 `lessons._lesson_rows_sql`（`vector_memory_runtime/lessons.py:686-704`）：`key >= 'L' AND key < 'M' OR key >= 'l' AND key < 'm'` 两个 key 区间 + `key LIKE 'lesson.%'` + `+is_deleted = 0` + `typeof(column) != 'blob'`（`_NO_BLOB_SQL`，lessons.py:711-714，手工编辑成 BLOB 的行被跳过）。排序 `ORDER BY updated_at DESC, key`（`get_lessons`，lessons.py:717-745）。

### 1.2 key 语义：`lesson.<md5hash>`

- `_lesson_slug(rule) = hashlib.md5(rule.encode()).hexdigest()[:12]`（`vector_memory.py:376-378`）。
- `_lesson_key(rule, repo_scope)`（`vector_memory.py:381-399`）：
  - 无 scope：`f"lesson.{md5(rule)[:12]}"`；
  - 有 scope：`f"lesson.{md5(rule + '\x00' + repo_scope)[:12]}"`（NUL 分隔防拼接碰撞）。**同一 rule 不同 scope = 两行两个 lesson**；身份即 `(rule, repo_scope)` 二元组（`lessons.py` delete_lesson 文档 831-833）。
- legacy 字符串行靠 key 反推：`_split_stored` 用"前缀 lower 后 re-hash 等于本行 key"确认分隔边界（lessons.py:262-297）；比较一律 `lower()` 而非 `casefold()`（ß→ss 会并错行，lessons.py:387-390）。

### 1.3 值形态（value_json）

写入端 `write_lesson` 存 mapping（`lesson_write.py:349-368`）：

```json
{
  "rule": "<规则文本>",            // 必有
  "category": "tool|preference|knowledge",  // clamp 到枚举，normalize_lesson_category(strict=True)
  "negative": "<要避免的事>" 或 null,   // NOT-子句；blank 归一为 null（lesson_write.py:271）
  "repo_scope": "<相对路径片段>",   // 仅当给了 scope；缺省 = 全局
  "applies": "always" | "on_topic", // 仅当 caller 声明；缺省 = unclassified
  "trigger": {"tool": "...", "command"/"arg"+"value", "match": "contains|prefix"},  // 可选
  "written_by": {"id": ..., "kind": ..., "name": ...}   // 仅当有已知写入人
}
```

- tier（applies）词汇表在 `lesson_tiers.py:13-23`：`always`（standing rule）、`on_topic`（past finding）、`unstated`（未声明，读取侧按 standing 处理，`LESSON_APPLIES_VALUES = ("always","on_topic")`）。**tier 是 AUTHORED（写入方声明），从不从 category/source/措辞推导**（`lesson_validation.py:186-215` `normalize_lesson_applies`：错拼 raises，缺省返回 None）。
- **legacy 字符串行**：`"<rule>"` 或 `"<rule> — NOT: <negative>"`（分隔符 `_LESSON_NEGATIVE_SEP = " — NOT: "`，lessons.py:80）。读取端 codec `decode_lesson_value`（`lesson_value_decode.py:20-34`）只接受 str；非 JSON/RecursionError/BLOB → `UNREADABLE` 哨兵，全路径跳过该行。
- 显示文本 `_lesson_display_text`（lessons.py:174-197）：mapping 重组为 `"<rule> — NOT: <negative>"`；嵌入文本 `_lesson_embed_text`（lessons.py:248-259）**只用 rule，不含 NOT 子句**。
- 备用存储：JSONL `lessons.jsonl`（`learn.py:122`），行对象 `Lesson{ts, rule, category, negative, repo_scope, applies, written_by}`（learn.py:158-183），`_MAX_LESSONS_TOTAL = 200` 超限按 findings→unclassified→always 顺序逐级最旧先逐出（learn.py:123, 251-290）。向量库填充后即取代 JSONL 注入（按 population 判定，`context_assembly/store_admission.py:838-888`）。

### 1.4 规模

单仓 1.9 万+ 行 lesson 仍可写（`lesson_candidates.py:5` 提到 19,428 行安装实例）；写入去重通过常驻候选索引避免全表扫描（见 §3.6）。

---

## 2. write_lesson 完整流程

入口 `VectorMemoryStore.write_lesson`（`vector_memory_runtime/lesson_write.py:122-823`）。

### 2.1 两条写入路径

**A. 显式：`learn_add`（用户说 "remember X"）**

1. 模型调 MCP 工具 `learn_add`（schema `LEARN_ADD_SCHEMA`，`validation_parts/core_agent_schemas.py:274-304`：rule 必填 ≤`MAX_SHORT_STRING`=500 字符（`constants.py:1999`），category 枚举，negative/repo_scope/applies/trigger 可选）→ `mcp_tools/learn.py:214-284`：剥掉泄漏的 wrapper 标签、治理门 `capabilities.memory_writes`、拒绝 legacy `scope="workspace"`，POST `/api/lessons`；trigger 另发 PUT `/api/lessons/trigger`。
2. 路由 `dashboard/handlers/cron_lessons.py:364-534`：同一 schema 校验 → **origin gate**（§4）→ 落到该会话 silo 的向量库 `write_lesson(source="user_explicit", confidence=1.0)`；无向量库则写 JSONL。
3. CLI `kirocrew learn add`（`cli_commands_learn.py:199-287`）同样经 `gate_learn_add_turn` 后调 `write_lesson`。
4. 人在 dashboard 上点 Add：不走 origin gate（`request.get("internal_auth") is True` 才 gate，cron_lessons.py:455-459）；Slack 共享成员在自己 turn 里存的 tip 强制 `source="slack_member_tip"` + `applies="on_topic"` + 去 negative + 去 preference 类目（cron_lessons.py:442-454）。

**B. 隐式：consolidation（会话结束后 LLM 检测纠正模式）**

1. consolidation prompt 显式要求（`history_consolidation_pass.py:976-1001`）：
   - `"lessons": Array of corrections the user taught (e.g. "no, do X", "always Y", "never Z")`，每项 `{rule, negative, category, repo_scope, applies}`；
   - `applies` 使用与 learn_add 同一份 `LESSON_APPLIES_INSTRUCTION`（lesson_validation.py:143-155，要求模型按用户原话判断 always vs on_topic，判断不出就省略）；
   - `repo_scope` 仅当纠正确属某个代码库，给相对路径片段；错形**整条丢弃**；
   - **"IMPORTANT: Only extract lessons that the user did NOT explicitly ask to remember (those are already saved via learn_add). Only extract implicit corrections the user made without saying 'remember'."**（998-1000 行）— 这就是显式优先于隐式的写侧保证；
   - `Max {_MAX_LESSONS_PER_CONSOLIDATION} items`，`_MAX_LESSONS_PER_CONSOLIDATION = 10`（`vector_memory_constants.py:19`）。
2. 写入 `_save_lessons`（`history_consolidation_memory.py:1028-1147`）：非串 rule 跳过；先 `embed_lesson(rule)` 再 `write_lesson(rule, category=item.get("category","knowledge"), negative=..., source="consolidation", applies=self._lesson_tier(item), repo_scope=..., source_ref=f"consolidation:{key}", ...)`。`_lesson_tier` → `extracted_lesson_applies`（lesson_validation.py:239-258）：模型给了未识别 tier 只 warning 并存为 unstated，不让 raise 丢掉整条。

### 2.2 write_lesson 主体（lesson_write.py:122-823）

顺序（每步都是 refusal 即返回 `LessonWriteResult(REFUSED, code)`，不删任何已存行）：

1. **volatile 拒绝**：`contains_volatile_lesson_fact(rule, negative)`（lesson_write.py:239-240；`lesson_validation.py:83-100`：运行时模型身份断言 / 模型选择祈使句正则 `_VOLATILE_MODEL_FACT_RE`、`_BEHAVIORAL_MODEL_PIN_RE`）→ `"volatile_session_fact"`。
2. **长度拒绝**：`oversized_lesson_reason`（lesson_validation.py:103-124），rule/negative 各 >`MAX_SHORT_STRING`(500) → `"rule_too_long"/"negative_too_long"`；`source=="migration"` 豁免。
3. **UTF-8 拒绝**：孤代理（JSON 合法但 `str.encode()` 崩）→ `"rule_not_utf8_encodable"`（lesson_write.py:255-256）。
4. **归一化**：negative strip/None；非串 negative/scope 当缺失（防 consolidation 直传 LLM 输出崩溃，267-275）；`repo_scope` 必须过 `scope_is_admissible`（否则 `"scope_inadmissible"`，287-290）再 `canonical_scope`；category clamp；`applies = normalize_lesson_applies(applies)`（错拼 raise = caller bug，312）。
5. **置信度**：`confidence = 1.0 if source == "user_explicit" else 0.9`（lesson_write.py:370）。写入前 `validate_semantic(key, value, confidence, source)` preflight（371-375），**先验值后去重**，防止"旧行已删、新值被拒"的两头空。
6. **候选集**：`_lesson_candidates.candidate_lesson_rows`（§3.6）；无索引时回退 `lessons.lesson_rows_in_scope`（lessons.py:344-363，scope-local 过滤 + `_lesson_scope_unusable` 行排除）。
7. **Pass 1 — 精确匹配** `resolve_exact_rule`（lessons.py:366-501）：mapping 行按 stored rule 文本 lower 相等判定身份（与 key 无关）；命中后：
   - 裸重提交且 stored 已有 NOT 子句 → `UNCHANGED("kept_stored_clause")`；
   - negative 相同 → `UNCHANGED`；
   - 否则**富化（enrichment）**：附加 submitted negative，写回**原 key**；`category`、`repo_scope`、`applies`、`trigger` 均 **write-once**，富化永不改写（lessons.py:443-477；改 tier 走 `update_lesson_applies` lesson_write.py:835-920，改 scope/category 是 delete+re-add）。富化后 validate，再由共享尾部提交；outcome = `ENRICHED`。
8. **Authority pre-pass（V1 且非 user_explicit）**（lesson_write.py:473-540）：在第一次删除前，对"纯语义匹配"（cosine >0.85 且不被 substring/topic 分支先认领）的行检查 `_outranks_write`（lesson_write.py:63-75：stored `source=="user_explicit"` 或 stored confidence **严格大于** 本次）→ `DEDUPED("semantic_similarity", winner=...)`。
9. **Pass 2 — 通用去重扫描**（lesson_write.py:545-686，V2 跳过、pass 1 已认领则跳过）：逐行按 substring → topic overlap → cosine 三分支（详 §3）。**所有 supersede 只入队 `deferred_supersedes`**，任何分支返回 DEDUPED（`higher_authority_overlap` / `stored_clause_kept` / `substring_covered`）都不删任何行。
10. **提交** `set_semantic`（699-721；被拒可生成 review proposal，`proposal_id`）。**提交成功后才 drain 队列**（722-781）：`delete_semantic(key, source, expect_value_json=d_body, superseded_by=key, supersede_reason=...)` — compare-and-delete，行体已被改则跳过（"Lesson supersede skipped"）。
11. **向量提交**：`rule_emb` pack 成 float32 blob，单位向量校验失败置 NULL（783-790）；`_vector_commit` 内检查 `_space_generation` 防模型换代（791-812）；写后 `note_key_write` 刷新候选索引。
12. 返回 `LessonWriteResult`（`write_outcomes.py:36-198`）：outcome ∈ `INSERTED/ENRICHED/UNCHANGED/DEDUPED/REFUSED`；`superseded` 记录被删除的规则文本（**谁删了什么必须可见**）；truthiness = `wrote`。

### 2.3 tier 划分规则总结

- **唯一来源是写入方声明**：learn_add 的 `applies` 字段 / consolidation 模型的 `applies`；缺省 = unstated，**读取侧一律按 standing rule 伺服**（`_lesson_applies` lessons.py:158-171）。
- `memory.lesson_tier_policy`（`memory_tier_policy.py:1-63`，enforce 时）在代码层复核 consolidation 的新 lesson：模型标 `on_topic` 保持；**未标 → on_topic**；标 `always` 仅当 `user_quote` 被证实（quote 出现在本人 turn 且 `support_score` cosine ≥ `SUPPORT_COSINE = 0.6`，quote ≥ `MIN_QUOTE_TOKENS = 3` 个有效 token）才保持 always，否则降 on_topic。永不删行；shadow 模式用单独 quote call 测量并记录 "re-teach"（人被逼重说一遍，`RETEACH_COSINE = 0.85`）。
- origin gate（§4）对非人来源的 standing 声明整体降级为 on_topic。

---

## 3. 去重规则（精确算法）

三条通用规则 + 两条保护规则，全部 **scope-local**（`lesson_rows_in_scope`，lessons.py:344-363；跨 scope 永不 supersede/enrich/decline）。

### 3.1 文本比较基面

- 比较文本 = `_lesson_embed_text`（mapping 行 = rule 本体，**不含 NOT 子句**；legacy 行 = 存储文本）；报告文本 = `_lesson_display_text`（含子句；`lesson_write.py:546-556`）。
- 双方 lower 后比较：`rule_lower / existing_lower`（lesson_write.py:549-556）。
- **folded 关键词**：`topic_keywords(text) = keywords(fold_lesson_text(text))`（`memory_lesson_words.py:85-103`）：NFKC 折叠全角、İ→i、去不可见字符，再 lower。
- `keywords(text)`（memory_lesson_words.py:27-82）：`\W+` 切词（组合符号保留），**长度 >2 且不在 STOP_WORDS**（27 个停用词：always, never, use, do, dont, don't, the, a, an, to, in, for, and, or, not, is, it, my, i, me, should, must, that, this, with, be, of, on, no, yes）。请求侧另有 CJK 处理（`split_cjk_word`/`cjk_parts`，lesson_validation.py:275-317：CJK 连续串产出相邻两字对）。

### 3.2 substring 匹配（lesson_write.py:586-615）

- `rule_lower in existing_lower`（新 rule 是旧行的子串）→ 旧行更概括，**新写被拒**：`DEDUPED("substring_covered", winner=existing_report)`（除非 `covering_row_arrives_less_often`，见 3.5）。
- `existing_lower in rule_lower`（旧行是新 rule 的子串）→ 新 rule 更长：若"被拒于 outrank 行但只在词中包含"（`_stands_as_whole_words`，lesson_write.py:92-99：两端同时是 ASCII 字母/数字/下划线才算连读，`"use uv" in "reuse uvicorn"` 不算包含）则同样拒绝；否则若 `may_retire_existing` → **queued supersede**（理由 `"contains"`）。
- **子句保护** `keeps_clause`（lesson_write.py:576-583）：`negative is None and source=="user_explicit" and existing.source=="user_explicit" and may_retire_existing and not covering_row_arrives_less_often and _row_has_clause(existing)` → 若新 rule 关键词 ⊆ 旧行关键词（纯复述，未加信息）→ `DEDUPED("stored_clause_kept")`，用户的 NOT 子句永不丢。

### 3.3 topic overlap（lesson_write.py:617-643；`memory_lesson_words.py:69, 101-131`）

```
ratio = |rule_words ∩ existing_words| / max(len(rule_words), len(existing_words))
若 ratio >= TOPIC_OVERLAP (= 0.5) → 同一主题
```

- **分母取较大集合**（不是较小）：避免两词短规则吃掉十九条长规则。
- **near-copy 兜底（keyword-less 半区）**：`topic_overlap` 中当任一侧 keyword 集为空（如 "use uv" 全是停用词/短词），改比 `subject_words`（memory_lesson_words.py:106-117：折叠后去掉 stop+directive 词（avoid/prefer/skip/stop/forbid/ban/allow/enable/disable），保留 `--flag` 与 `C#`/`C++` 型记号）：双方 subject_words 相同且非空 → 判 1.0（同一主题）；否则 0.0。因此 "avoid uv" 与 "use uv" 同主题，"pin uv" 与 "use uv" 不是。
- 命中 0.5 后同样受 `declines_on_match`（outrank）/ `keeps_clause` / `may_retire_existing` 三重门控；retire 时 queued supersede，理由 `"NN% keyword overlap"`。

### 3.4 语义相似（cosine；lesson_write.py:645-686）

- `sim = similarity(existing_row) > 0.85` → near-duplicate。行无 embedding 或维度不匹配 → 永不比较（本次写入不替别人补嵌）。
- **Newest wins**，无长度 tie-break（理由写在 659-668：纠正常比被纠正的旧 lesson 更短，按长度取舍会专删纠正）。
- V2（`algorithm_version == "v2"`）**禁用 cosine 删除**（lesson_write.py:542-545；candidates 对 V2 也不提名 cosine 候选，lesson_candidates.py:454-456），冲突靠显式删除+审查。
- near-copy 第二道闸（`memory_lesson_dedup.py`，`memory.member_lesson_dedup` 默认 enforce）：consolidation 新行 ① 规范化文本与同 scope 同 tier 的活行相等（`same_item` step 1-2）→ 不写；② backfill 拿到向量后，与 leader 组做向量匹配（`memory_item_identity.py:41` `SAME_ITEM_COSINE = 0.95`）且 leader 在 leader 序之前 → **retire 新行**（可 `restore_retired` 回滚）。**`user_explicit` 永不被 fold**：它从不是这里的"新行"，且在 leader 序中永远领先（memory_lesson_dedup.py:29-31, 110-115）。会给 stored 行补 NOT 子句的候选不折（`adds_clause`，189-196）。
- 渲染时第三道闸（`memory_lesson_fold.py`，`memory.lesson_fold` 默认 enforce）：cosine ≥0.95 或文本相等的近重复对，规则块只留 leader，加一行 `[Folded {count} near-duplicate rules; learn_list shows all.]`（FOLD_NOTICE，68 行）；访问序 = authority level 先、新在前，user-taught 恒为 leader（19-25 行）。

### 3.5 tier 权限门（`tier_permissions`，lessons.py:504-529）

- `may_retire_existing = submission_is_standing or existing_is_finding`：**finding（on_topic）永不 retire standing/untagged 行**；反向允许（把 finding 升级为规则本来就是要做的）。
- `covering_row_arrives_less_often = submission_is_standing and existing_is_finding`：standing 提交被一个 on_topic 行"覆盖"时**不拒绝而是照存**（on_topic 行只在它的 topic 到场，若拿它拒掉 standing 规则，其他 turn 就永远看不到该规则）。

### 3.6 候选索引（`lesson_candidates.py`）

常驻索引（每 lesson：lowered rule 文本、keyword 集、subject 集、256-bit 随机超平面向量 sketch 32B）。一次 write 查询三类 key：
1. 文本包含（双向 `in`）；
2. keyword posting lists 预筛（共享数 ≥ ⌈|rule_words|/2⌉）再精确 ratio ≥0.5；subject_words 命中 keyword-less 半区；
3. （仅 V1）Hamming ≤ `_SKETCH_MAX_DISTANCE = 72` 的近邻（cosine 0.85 ≈ 45±6 bits 翻转，72 bits 截断保 ≈99.99% 召回），取最近 `_SKETCH_NEIGHBOURS = 64`，**所有 outrank 行不限量入选**（veto 权），cap 外行回表精确复核 cosine（`_COSINE_LINE = 0.85`，lesson_candidates.py:62-70, 391-407）。

索引只**提名**，所有行从 SQLite 重读后再跑旧检查；无 numpy/data_version 或首次写入 → `None` → 全表扫描。索引一致性由 `PRAGMA data_version` + 写后 `refresh` 维护。

---

## 4. Origin Gate（`memory_origin_gate.py`）

配置项 `memory.lesson_origin_gate`，模式 `off | enforce`（默认 enforce，74-75 行；shadow 等遗留值读作默认）。

### 4.1 turn 分类（`classify_turn`，110-129）

- `automatic`：role ∈ {`nudge`, `inject`, `subagent`, `system`}（`_AUTOMATIC_ROLES`，92 行）；或未打标记的 `user` 行（cron wake、旧标记前的 transcript）。
- `human`：`user` 行且 `meta[HUMAN_TURN_META_KEY] is True`（ALLOWLIST 语义——gateway 在人可达的发送路径上打标；人 typing 的 steer 也带）。
- `agent`：未标记 `user` 行但有 `meta.relay` 或内容以 `_RELAY_PREFIX` 开头（session_send 信封）。
- 被撤回的 steer（`is_retracted_steer_row`）不算任何输入行。

### 4.2 consolidation 降级（`gate_consolidation_lessons`，194-229）

- `off`：原样返回。**messaging-channel 会话（`is_channel_session_key(session_key)`）整段豁免**（212 行；多数 channel transport 不给人的行打 `meta.human`，allowlist 会把人读成 automatic）。
- `enforce` 且 span **无任何 human turn**（`has_human_turn`，132-134）：span 提取的 **全部 lesson**（前 `_MAX_LESSONS_PER_CONSOLIDATION = 10` 条）经 `_demoted`（263-273）改写：`applies = "on_topic"` 且**删除 negative 字段**——防止降级行的精确规则重提交把 agent 文本以 NOT 子句形式富化进 standing 行。
- span 有 human turn → 各 lesson 保持自己提交的 tier，即使旁边混着 agent turn（本 gate 只看 span，不做 lesson→turn 归因；逐条按本人原话判定是 `memory.lesson_tier_policy` 的职责，模块文档 35-38 行）。

### 4.3 learn_add 降级（`gate_learn_add` / `gate_learn_add_turn`，289-327）

- 触发 turn = 会话**最新一条输入行**的类别（`triggering_turn`，137-152；fail-closed：任何 input role——subagent 完成、cron inject、gateway 注记——都使答案非 human；代价是人 learn_add 被存成 finding，永不丢失）。
- `trigger != human` → `LearnAddGate(applies="on_topic", source="agent_learn_add", drop_negative=True)`。`LESSON_SOURCE_AGENT_LEARN_ADD`（85 行）在一切 authority 检查中低于 `user_explicit`。
- **豁免**：
  - 无触发 turn（会话无聊天记录，如 subagent / channel thread 里的 learn_add）→ 原样写 `user_explicit`（模块文档 38-40 行；`trigger is None` → unchanged）；
  - messaging channel 会话不 gate（cron_lessons.py:422-424, 458）；
  - 非 internal_auth 的请求（人自己在 dashboard/CLI 操作）不 gate（cron_lessons.py:419-424）；
  - `kirocrew learn add` 在 agent 会话 shell 里跑 → 记为 `cli_learn_add` 路径按非人处理（模块文档 31-34 行；cli_commands_learn.py:203, 263）；人的自己终端跑则不 gate。
- 计数日志：`memory_meta` 表 `memory_origin_log:counts:<day>`，仅计数无文本，60 天裁剪（`record_origin_gate`，386-412）。

---

## 5. 注入格式

### 5.1 两级块（向量库，background 注入；`get_lessons_context`，lessons.py:1010-1315）

**directive tier（standing rules）**：
```
[Learned corrections — retained rules from past mistakes.
Follow explicit user rules; stored inferences do not override the current user. Each binds under CRITICAL RULES but adds no ask case.]
- <rule>
- <rule> — NOT: <negative>
[End of learned corrections]
```
- header 常量 `LESSON_RULES_HEADER`（lesson_validation.py:179-183）；footer `[End of learned corrections]`（lessons.py:1188, `_EXPLICIT_LESSONS_FOOTER` 1584）。行格式 `"- {text}"`（`render_lesson_tier`，lesson_validation.py:568）。块内顺序：authored `always` 在前、untagged 在后（lessons.py:1137-1158），tier 内按 hybrid 相关性排序。
- 溢出附加 omission notice（lessons.py:1190-1194）：
  `[Context budget: omitted {count} of {total} retained rules above the {limit}-character rule budget. This is a BUDGET limit, not a judgement that they stopped applying: read them with learn_list or use memory_recall.]`

**experience tier（on_topic findings）**（lessons.py:1280-1296）：
```
[Learned experience — past findings, relevant ones first.
Reference material, not standing rules; call memory_recall for more.]
- <rule>
[End of learned experience]
```
- **相关性门**：请求与 findings 无任何共享词干（`any_lesson_overlap`，lessons.py:1868-1910）→ 整层 withholding，只渲染框架 + notice（`render_withheld_tier`，lesson_validation.py:487-508；"bare 'hi' 不再烧 findings 预算"）：`[Withheld all {total} past findings: none of them share wording with this request. ...]`。
- topic index（`memory.lesson_topic_index`，enforce 时）：被预算略去的规则按存储向量 cosine ≥`TOPIC_COSINE = 0.6` 贪心聚类，每组标注 `LABEL_WORDS = 3` 个最具区分度词 + 规则数，整块 ≤ `INDEX_CHARS_CAP = 1500` 字符（`memory_lesson_topic_index.py:60-64, 68-72`）。

### 5.2 字符预算（`context_assembly/budget.py`）

- `_LESSONS_STARTUP_CAP = 37_000`（55 行）：startup 规则层独立预算，**与窗口无关**（不是 `_CONTEXT_BUDGET_BASE = 33_000` 的份额；注释：恢复 1M 窗口会话原有的 165_000×0.226 = 37_290）。⚠️ 你提到 "37250"：0.19.0 源码无此字面量；最近的是 `37_000`（实际生效）与注释推导值 `37_290`（budget.py:54）。
- `_LESSON_EXPERIENCE_CAP = 33_000 × 0.05 = 1_650`（69 行）；`_LESSONS_CAP = 33_000 × 0.226 = 7_458`（49 行，普通/显式路径预算）。
- **hard_cap**（模型安全上限）由调用方算出（store_admission.py:1117-1119）：`hard_cap = caps.protected_context − len(essentials) − reserved`；`protected_context = max(_PROTECTED_CONTEXT_FLOOR = 99_000, window×4字符/token×0.125)`（budget.py:177-179, 281-284）。规则层先取 `tighter_lesson_budget(directive_budget, hard_cap)`；experience 层拿 `hard_cap − len(directive_block)` 剩余（lessons.py:1239-1242，`max(1, …)` 防止 0 被解读为无界）。两级预算**加在一起**受 hard_cap 约束，规则层优先。
- ⚠️ "最多 50 条"：注入路径**没有 50 条的条目上限**，是字符预算制。50 相关常量是：`LESSON_LIST_LIMIT = 50`（`validation_parts/input_bounds.py:207`，`GET /api/lessons` 与 `learn_list` 默认页大小/最大 500）；`_MAX_IMPORTED_LESSONS = 50`（onboarding 导入，onboarding_plan.py:72）；每 turn 追加注入 `_TURN_LESSONS_MAX = 3` 条 / `_TURN_LESSONS_CHARS = 2_000` 字符（store_admission.py:50-51）。

### 5.3 排序与逐 turn 注入

- `rank_lessons`（lessons.py:1646-1739）：有查询向量时 0.6/0.4 hybrid（关键词半 = rarity-weighted overlap `log((N+1)/(df+0.5))` / √行词数，再乘 `_keyword_half_scale`（median 行下 1 个最稀有词贡献 `_RARE_WORD_KEYWORD_HALF = 0.1`），cap 1.0；向量半 = cosine clamp ≥0）；无向量纯 lexical。tie 依次按 lexical、稳定保持 newest-first。
- **`memory.rule_authority_order` enforce 时**：规则块先按 authority level 排序（L1 `source=="user_explicit"` → L2 user-quoted（当前无行，memory_rule_authority.py:72-75）→ L3 其余），层内保持 authored-first + 相关性（memory_rule_authority.py:14-17, 78-80；lessons.py:1154-1160）。
- 显式 recall（`memory_recall`）路径：`recall.py:366` → `get_lessons_context(query_text=...)` 无 hard_cap，cap=0 无预算；渲染含 `Showing {n} of {total} lessons, {order} first; {m} omitted.` 头（lessons.py:1324-1332），`truncate_explicit_lessons` 只在单条超限时截断加 `… [truncated]`（lessons.py:1588-1605）。
- follow-up 消息追加（`turn_lessons`，lessons.py:1480-1562）：候选须与请求共享 ≥`_TURN_LESSON_TERMS = 2` 个**稀有**词干（出现在 ≤`_TURN_LESSON_RARITY = 0.01`×N 行且 ≥1 行），按 ∑稀有权重/√长度排序，`shown` 回调去重（会话已注入过的不重复），每条 +3 字符（"- " 与换行）计入 2,000 字符。
- JSONL 后备存储注入同构（`learn.py:1026-1182`）：无向量排序，用 `order_by_request_relevance`（lesson_validation.py:423-458，未分词非 stem 的 lexical overlap）逐层排序。

---

## 6. 显式 > 隐式的优先级

1. **写侧隔离**：consolidation prompt 明令只提取用户没说 "remember" 的隐式纠正（history_consolidation_pass.py:998-1000），显式请求走 learn_add，两条路径天然不重叠。
2. **confidence**：`user_explicit` = 1.0，其他 = 0.9（lesson_write.py:370）。
3. **authority**：`_outranks_write`（lesson_write.py:63-75）——`user_explicit` 行压倒一切来源；无任何写入能压过 `user_explicit` 写入（`source == "user_explicit"` 直接 False）。authority pre-pass + 三分支 declines 都用它。
4. **never folded 用户教的**：`user_explicit` 在 lesson_dedup（memory_lesson_dedup.py:29-31, 110-115 "A lesson a person taught (user_explicit) is never folded"）与 lesson_fold（memory_lesson_fold.py:19-25 "A user-taught row is always a leader"）中恒为 leader/永不 retire；`slack_member_tip`、`agent_learn_add` 均刻意不是 `user_explicit`（memory_origin_gate.py:82-89 注释）。
5. **NOT 子句保留**：人的行带子句时，裸重提交（即使来自人自己）被 `stored_clause_kept` / `kept_stored_clause` 拒绝，不改写（lesson_write.py:102-113, 576-583；lessons.py:428-436）。
6. **注入排序**：authored directives 先于 untagged（lessons.py:1131-1158），L1 先于 L3；recall header 明示 "Follow explicit user rules; stored inferences do not override the current user"（lesson_validation.py:179-183）。
7. **tier write-once**：enrichment 不降级已声明 tier 的 standing 行（lessons.py:467-476）。

---

## 7. lesson_triggers（工具调用时检查的 lesson）

语义：lesson value 可带 `trigger`；**匹配的工具调用执行前**把该 lesson 作为 steer notice 注入一次/会话。**从不拒绝调用**（要拒绝请写 PreToolUse hook，`lesson_triggers.py:1-8`）。配置 `memory.lesson_triggers`：`off | shadow | enforce`（runtime `lesson_triggers_runtime.py:31-35`；shadow 只计数不通知）。

### 7.1 trigger 形态与校验（lesson_triggers.py:20-114）

- `tool == "shell"`：`{tool, command, match}` — 对 shell 命令行匹配（`SHELL_TOOL = "shell"` 也代表任意 shell 工具名，`trigger_matches` 271-290 用 `SHELL_TOOL_NAMES` 判定 shell 调用）。
- 其他工具：`{tool, arg, value, match}` — 对该参数值匹配；arg 与 value 必须成对。
- `match ∈ ("contains", "prefix")`（默认 contains）；`tool` ≤200 字符，pattern ≤500 字符；未知键拒绝（`parse_trigger`，90-114）。
- 匹配窗口 `MATCH_WINDOW_CHARS = 16 * 1024`（23 行）：只匹配命令/参数前 16KB，模式不能拖垮调用。

### 7.2 shell 匹配规则（lesson_triggers.py:136-261）

- `_lex` 只接受简单 shell 语法（词、单/双引号、空白、`; & | < >` 换行分隔）；含 `\ $ \` ( ) # < > \r` 或未闭合引号 → 退回 `_raw_tokens`（shlex posix=False，quotes 跨行保留）。
- `_command_segments` 按 `&& || | ; & |&` 与换行切段，剥离前置 `NAME=value` 赋值得 argv；引号内 `;` 是参数不是分隔。
- `prefix` 匹配按命令起始对齐：pattern 的每条命令按序匹配 line 中连续命令段的词前缀（`~` 双侧按 shell 语义展开）；非 shell 参数值（路径等）允许 `text.startswith(pattern)` 或单命令 prefix。

### 7.3 运行时（lesson_triggers_runtime.py）

- `check_call(store, names, tool_input, session_key=...)`（211-232）：`triggered_lessons` 读 store 中**带 trigger 且 unscoped** 的可伺服 lesson（`_triggered`，130-132；repo-scoped lesson 不查——调用不说明所在 repo）；行每次调用重读并过 eligibility，删改/过期行不显示。key 缓存 10s（`CACHE_SECS = 10`，35 行）。
- `names` 是 trusted names（harness 身份 + MCP 形式，**不含模型自写 title**，`trusted_names` 235-246），调用无法靠改名躲过。
- enforce 时 `WarnLedger`（lesson_triggers.py:322-357，进程级，max 2048 会话）保证每 lesson 每会话只显示一次；通知未送达可 `forget` 回滚。notice 文本（370-382）：
  ```
  [Learned corrections — saved earlier, shown at the tool call they are about.
  Follow explicit user rules; stored inferences do not override the current user.]
  - <rule>
  [End of learned corrections]
  ```
- shadow/enforce 计数写 `memory_meta` 的 `memory_lesson_trigger_log:counts:<day>`（仅计数，60 天，161-208）。任何失败只 warning，绝不阻塞工具调用（230-232）。

### 7.4 "什么对话模式触发 lesson"（写入侧）

lesson 的产生触发（区别于上面工具触发）只有两处：用户显式 "remember X" → learn_add；consolidation LLM 按 prompt 指令（`"no, do X"`, `"always Y"`, `"never Z"` 等隐式纠正模式）从人未说 remember 的对话中提取（history_consolidation_pass.py:977-1000）。trigger 字段只是 lesson 的**展示时机**属性，由 learn_add 的 `trigger` 参数或 `update_lesson_trigger`（lesson_write.py:923+）设置。

---

## 8. 关键常量速查

| 常量 | 值 | 位置 |
|---|---|---|
| `_LESSON_NEGATIVE_SEP` | `" — NOT: "` | vector_memory_runtime/lessons.py:80 |
| `_lesson_slug` 长度 | md5 hexdigest 前 12 | vector_memory.py:376-378 |
| `MAX_SHORT_STRING`（rule/negative 上限） | 500 | constants.py:1999；lesson_validation.py:103-124 |
| `confidence` | user_explicit=1.0，其他=0.9 | lesson_write.py:370 |
| cosine supersede 线 | > 0.85（V2 禁用） | lesson_write.py:658；lesson_candidates.py:70 |
| `TOPIC_OVERLAP` | 0.5（分母取较大 keyword 集） | memory_lesson_words.py:69, 120-130 |
| `STOP_WORDS` | 27 词 | memory_lesson_words.py:27-60 |
| `DIRECTIVE_WORDS` | 9 词 | memory_lesson_words.py:64-66 |
| `SAME_ITEM_COSINE`（near-copy 向量判定） | 0.95 | memory_item_identity.py:41 |
| sketch 参数 | 256 bit / 距离 72 / 邻居 64 | lesson_candidates.py:62-70 |
| `_MAX_LESSONS_PER_CONSOLIDATION` | 10 | vector_memory_constants.py:19 |
| `_MAX_LESSONS_TOTAL`（JSONL 行上限） | 200 | learn.py:123 |
| `LESSON_LIST_LIMIT`（list/API 页大小） | 50（max 500） | validation_parts/input_bounds.py:207-208 |
| `_LESSONS_STARTUP_CAP`（规则层预算） | 37_000 字符 | context_assembly/budget.py:55 |
| `_LESSON_EXPERIENCE_CAP` | 33_000×0.05 = 1_650 | context_assembly/budget.py:69 |
| `_LESSONS_CAP`（普通路径） | 33_000×0.226 = 7_458 | context_assembly/budget.py:49 |
| `protected_context` | max(99_000, window×4×0.125) | context_assembly/budget.py:177-179, 281-284 |
| `_TURN_LESSONS_MAX / _CHARS` | 3 条 / 2_000 字符 | context_assembly/store_admission.py:50-51 |
| `_TURN_LESSON_TERMS / _RARITY` | 2 / 0.01 | lessons.py:1476-1477 |
| `_ROW_CJK_PARTS_CACHE_SIZE / _LESSON_RENDER_CACHE_SIZE` | 4_096 / 16_384 | lessons.py:554, 1395 |
| trigger 参数 | tool ≤200, pattern ≤500, `MATCH_WINDOW_CHARS = 16*1024` | lesson_triggers.py:23-25 |
| trigger 运行时 | off/shadow/enforce；缓存 10s；计数 60 天 | lesson_triggers_runtime.py:31-36 |
| origin gate | off/enforce（默认）；channel 豁免 | memory_origin_gate.py:74-85, 210-213 |
| tier policy | off/shadow/enforce；`MIN_QUOTE_TOKENS=3`、`SUPPORT_COSINE=0.6`、`RETEACH_COSINE=0.85` | memory_tier_policy.py:103-134 |
| rule authority | L1 user_explicit / L3 其余；`POLICY_VERSION = 1` | memory_rule_authority.py:43-46, 68-75 |
| lesson fold | enforce（默认）；`POLICY_VERSION = 2`；`FOLD_NOTICE` | memory_lesson_fold.py:60-68 |
| topic index | `INDEX_CHARS_CAP=1500`、`TOPIC_COSINE=0.6`、`LABEL_WORDS=3` | memory_lesson_topic_index.py:60-66 |

---

## 9. 与任务描述假设的出入（忠实转录声明）

1. **cap 37250**：不存在该字面量。生效的是 `_LESSONS_STARTUP_CAP = 37_000`（规则层，窗口无关）+ 动态 hard_cap（`protected_context − essentials − reserved`，1M 窗口下远大于 37K）；注释中的 37_290 是历史推导值。
2. **最多 50 条**：注入按字符预算，无 50 条上限。50 属于 `LESSON_LIST_LIMIT`（learn_list / GET /api/lessons 页大小）与 onboarding 导入上限（`_MAX_IMPORTED_LESSONS = 50`）。
3. **"lesson.<md5hash> 语义条目"**：正确 —— `lesson.` + md5(rule[+\x00+scope]) 前 12 hex，存于 `semantic_memory`（物理为 `memory_items`，kind=directive），非独立表；JSONL `lessons.jsonl` 仅作未迁移/空库后备。
4. **置信度 1.0**：正确，但仅 `source == "user_explicit"` 时；consolidation 等为 0.9，且 stored confidence 严格更高即可在语义分支 veto 新写。

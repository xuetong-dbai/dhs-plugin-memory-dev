# KiroCrew 0.19.0 实现规格（06）：配置体系、记忆管理（edit/forget/revision）、pinned memory、dream 清理

> 源码根：`F:\code\kirocrew\KiroCrew\src\kiro_crew\`。本文所有行为均直接转录自源码，代码标识符保留英文。行号区间为 0.19.0 源码行号。

---

## 1. `memory.*` 配置键全表（config/memory_sections.py）

`MemoryConfig`（`memory_sections.py:251-979`）是顶层 `memory` 节的 DTO；每个字段用 `_meta()` 标注（标题、说明、enum、是否 `restart=True`）。命名存储 store 用 `MemoryStoreConfig`（`memory_sections.py:1435-1477`），经 `resolve_memory_store_config()`（`memory_sections.py:1816-1832`）把 store 覆盖项深合并到顶层 memory 原始 dict 上（`description` 是 store 专有元数据不参与合并；空字符串/None 的覆盖项被跳过，因此 store 只设 `embedding_provider` 时其余继承顶层 memory，而不是 `MemoryConfig` 默认值）。

### 1.1 模式枚举与全局常量（memory_sections.py:33-127）

| 常量 | 值 | 行号 |
|---|---|---|
| `STARTUP_RECALL_TIMEOUT_MAX_SECS` | 10.0 | 35 |
| `HISTORY_IDLE_HOURS_MIN` | 0.5 | 39 |
| `KIND_ROUTING_MODES` | `("off", "enforce")` | 43 |
| `PREF_KIND_ROUTING_MODES` | `("off", "shadow", "enforce")` | 46 |
| `EXTRACTION_INSTRUCTIONS_MAX_CHARS` | 2000 | 50 |
| `LESSON_ORIGIN_GATE_MODES` / `FACT_ORIGIN_GATE_MODES` | `("off", "enforce")` | 54 / 57 |
| `LESSON_TIER_POLICY_MODES` | `("off", "shadow", "enforce")` | 60 |
| `LESSON_FOLD_MODES` | `("off", "enforce")` | 62 |
| `PINNED_MEMORY_MODES` | `("off", "enforce")` | 65 |
| `RULE_AUTHORITY_ORDER_MODES` / `RELEVANCE_RULE_MODES` | `("off", "enforce")` | 68 / 71 |
| `SHADOW_RETIRED_STAGES` | `("kind_routing", "lesson_fold", "rule_authority_order", "relevance_rule", "lesson_origin_gate", "fact_origin_gate", "member_lesson_dedup")`（这些阶段存 `shadow` 一律读作默认值 `enforce`，见 76-84） | 76-84 |
| `MEMBER_LESSON_DEDUP_MODES` | `("off", "enforce")` | 88 |
| `LESSON_TOPIC_INDEX_MODES` / `INJECT_LESSONS_PER_TURN_MODES` / `LESSON_TRIGGERS_MODES` | `("off", "shadow", "enforce")` | 92 / 95 / 97 |
| `DREAM_MODES` | `("off", "propose")` | 100 |
| `CONSOLIDATION_SELECTION_MODES` | `("newest", "relevance")` | 104 |
| `EMBEDDING_PROVIDERS` | `("llama_cpp", "ollama_http")`；`OLLAMA_DEFAULT_URL = "http://127.0.0.1:11434"`；`OLLAMA_AUTH_SCHEMES = ("none", "aws_sigv4")`（未知 auth 直接报错不请求，防拼写错误签名泄露）；`OLLAMA_DEFAULT_AWS_SERVICE = "execute-api"` | 108-114 |
| `MEMORY_PROVIDER_MODES` | `("builtin", "replace", "augment")`；`STORE_PROVIDER_MODES = ("inherit", "builtin")`；`MEMORY_PROVIDER_TIMEOUT_DEFAULT_SECS = 3.0`；`MEMORY_PROVIDER_TIMEOUT_MAX_SECS = 10.0` | 118-122 |
| `MEMORY_INDEX_MODES` | `("off", "shadow", "on")`；`MEMORY_INDEX_EXACT_ROWS_DEFAULT = 20_000` | 126-127 |

读取规则统一：`*_mode_from(raw)` 系列函数（`memory_sections.py:1007-1169`）——存储值在枚举内则用之，否则（含 `"shadow"`、错误类型）读作字段默认值。特例：`inject_lessons_per_turn_mode_from()`（1136-1148）兼容旧布尔：`true`→`enforce`，`false`→`off`。`extraction_instructions_from()`（1025-1040）清洗文本并截断到 2000 字符。

### 1.2 `memory.*` 键（忠实转录；默认值即 `MemoryConfig` 字段默认）

| 键 | 默认 | 作用（源码 _meta 说明的忠实转述） |
|---|---|---|
| `embedding_provider` | `"llama_cpp"` | 向量嵌入后端（始终开启）。`llama_cpp` 进程内跑 vendored llama-cpp-python；`ollama_http` 发文本到 Ollama 服务器。旧值 `ollama`/`none` 自动迁移为 `llama_cpp`（`_coerce_embedding_provider`，1183-1196）。切换即换向量空间，存储嵌入后台重建。`restart=True` |
| `embedding_dim` | `1024` | 嵌入维度；改变需全量重嵌入，由 Settings 的 embedding-model 动作执行 |
| `ollama_url` | `"http://127.0.0.1:11434"` | `ollama_http` 时的 Ollama 基地址；非回环需 `ollama_allow_remote` 且 https |
| `ollama_model` | `""` | Ollama 嵌入模型名（如 `nomic-embed-text`），`ollama_http` 必填 |
| `ollama_allow_remote` | `False` | 允许非回环 Ollama URL |
| `ollama_auth` | `"none"` | 请求签名方式：`none` 或 `aws_sigv4`（需 botocore） |
| `ollama_aws_region` | `""` | sigv4 region；空则读 `AWS_REGION`/`AWS_DEFAULT_REGION` |
| `ollama_aws_service` | `"execute-api"` | sigv4 service 名 |
| `ollama_aws_profile` | `""` | AWS profile 名（只存名字，不存密钥） |
| `embedding_threads` | `4` | 显式查询/用户发起重嵌入的 CPU 线程数（默认按 CPU 数自适应，见 348-367） |
| `embedding_bulk_threads` | `1` | 后台语料嵌入（重嵌入扫描、导入、consolidation）线程数 |
| `embedding_bulk_duty` | `0.2` | 后台嵌入扫描的目标占空比，钳制到 [0.05, 1.0] |
| `embedding_idle_evict_secs` | `"auto"` | 闲置多少秒卸载嵌入模型；`auto` = 16GiB 内存及以下 600s，其余 3600s；0 常驻 |
| `embedding_weight_repack` | `True` | 保留 CPU 优化第二份权重副本（Apple Silicon 上省约 450MB 可关闭） |
| `embedding_child_process` | `False` | 嵌入模型放低优先级子进程运行 |
| `consolidation_write_child_process` | `False` | consolidation 的记忆写入放子进程 |
| `recall_pool_processes` | `0` | 为回合上下文读取（facts/episodes/lessons）服务的召回子进程数；0=进程内 |
| `recall_pool_worker_max_mb` | `3072` | 单个 recall worker 的内存上限（MB），空闲内存不足则不启动 |
| `embed_model_url` | `""` | 嵌入模型 GGUF 下载的 HTTPS 覆盖 URL（镜像/airgap）；`KIROCREW_EMBED_MODEL_URL` 环境变量优先 |
| `embed_model_path` | `""` | 本地 GGUF 模型绝对路径，替代内置 Qwen3-Embedding-0.6B；`KIROCREW_EMBED_MODEL_PATH` 优先 |
| `embed_model_id` | `""` | 自定义模型标签；向量空间身份是 `<label>:sha256:<digest>`，此键不能覆盖身份 |
| `embed_model_stamp` | `[]` | 受管文件身份（device, inode, 大小, mtime/change ns）；空列表=未验证 |
| `embed_rebuild_generation` | `""` | 受管显式重嵌入请求身份 |
| `embed_model_legacy_ids` | `[]` | 受管兼容标签，保持重启间向量匹配 |
| `semantic_confidence_threshold` | `0.8` | 语义搜索结果最低相似度 |
| `episodic_dedup_threshold` | `0.88` | 情景记忆去重相似度阈值 |
| `episodic_max_results` | `8` | 每次查询情景记忆最大结果数 |
| `episodic_max_count` | `10000` | V1 情景存储容量上限（V2 无自动容量淘汰） |
| `decay_rates` | `{}` | V1 专用：按 tag 的每日衰减率 `exp(-rate*days_old)`；`default` 键替换内置 0.03；多 tag 取最小速率；钳制 0..10 |
| `semantic_keys` | `[]` | 语义搜索索引的键 |
| `session_affinity` | `0.0` | V2：当前会话记忆在召回排名中的加性 boost，钳制 0..0.10 |
| `recency_boost` | `0.0` | V2：近期记忆最大乘性 boost（双曲衰减：7 天减半），钳制 0..1 |
| `history_idle_hours` | `3.0` | 闲置多少小时触发 history consolidation；加载时钳制不低于 0.5 |
| `history_max_days` | `365` | 保留的最大历史天数 |
| `backup_enabled` | `True` | 每日轮转备份每个活动 store |
| `backup_keep` | `7` | 每 store 保留的备份数；<1 视作 1 |
| `persistence_enabled` | `True` | 持久记忆总开关：关=停止自动写入且不注入新会话；会话内上下文不受影响；dashboard 显式编辑/删除仍可用 |
| `writes_enabled` | `True` | 只停自动写入，注入与 memory_recall 照常 |
| `lesson_extraction_enabled` | `True` | 关=consolidation 与 task runner 不再提取 lesson；其他写入与注入照常 |
| `repeated_failures_notice` | `False` | 每周最多一次，把 7 天内反复出现的工具失败提示到铃铛 |
| `show_lesson_sweep_notice` | `False` | 新 lesson 使 agent 移除旧矛盾 lesson 时，聊天中显示一行说明 |
| `kind_routing` | `"enforce"` | consolidation 对 `project.*` 事实做一次小的 kind 标注调用：`enforce` 跳过 state 项、写 fact/event；`off` 不调用全写。存 `shadow` 读作 `enforce` |
| `pref_kind_routing` | `"off"` | `pref.*`/`user.*` 是否同样做 state 检查 |
| `extraction_instructions` | `""` | 自由文本引导 consolidation 提取什么/不存什么；只引导不硬过滤；截断 2000 字符 |
| `lesson_origin_gate` | `"enforce"` | 无人发送的回合（其他会话消息、auto-nudge、cron/heartbeat）学到的 lesson 降级为 `on_topic` finding，不许成为常驻规则 |
| `fact_origin_gate` | `"enforce"` | 无人发送的回合不写/不删 `pref.*`/`user.*` 事实、不改 preferences 文件 |
| `defer_unattended_consolidation` | `False` | 纯无人回合的 consolidation 延后到含用户消息的 pass（120 行积压或最老 24h 强制执行）；两个 origin gate 为 enforce 时本键无效 |
| `lesson_tier_policy` | `"off"` | 新 lesson 的层级策略；`enforce` 时无用户原话支撑的 lesson 存为 `on_topic` finding |
| `lesson_fold` | `"enforce"` | 会话启动规则块折叠近重复规则（同 scope/tier 且文本相同或余弦 ≥0.95），保留第一份（用户 taught 优先、再最新）；learn_list 仍显示全部 |
| `pinned_memory` | `"enforce"` | `enforce` 保留并发送聊天 pin 的记忆；`off` 不发送也不改变已存的 pin |
| `lesson_topic_index` | `"off"` | 规则块后附一条 ≤1500 字符的主题索引（每主题一行 top 词 + 规则数），提示用 memory_recall；`enforce` 才注入 |
| `rule_authority_order` | `"enforce"` | 规则块排序：用户自己保存的规则（learn_add/dashboard/CLI）先、推断规则后；预算不变 |
| `member_lesson_dedup` | `"enforce"` | 私有 store 将 consolidation lesson 折叠进已存同规则副本（文本相同或余弦 ≥0.95），以保存 revision 的方式 retire 新近拷贝 |
| `relevance_rule` | `"enforce"` | 词匹配准入：只计 ≥3 字母/数字的词与中日韩两字符对 |
| `dream` | `"off"` | 离线清理 pass：`propose` 每 store 每天至多一次，一次 200 行（见 §5：实际常量 `ROWS_PER_RUN=2500`，_meta 文本为旧值）、10 分钟，写审批列表，不应用任何内容 |
| `consolidation_selection` | `"newest"` | 行过多时给模型看哪些：`newest`（默认，最新更新优先）或 `relevance`（匹配对话 + 轮转切片） |
| `inject_memory` | `True` | 新会话注入记忆块（preferences、活动索引、近期会话摘要） |
| `inject_lessons` | `True` | 新会话注入 learned-corrections 与 user-profile 块 |
| `inject_lessons_per_turn` | `"off"` | 每条消息追加最多 3 条匹配且本会话未展示过的 lesson；`shadow` 只记录到本地 injection receipts |
| `lesson_triggers` | `"off"` | 检查带触发器（工具名+参数模式）的 lesson；从不拒绝/允许调用（PreToolUse hook 才拒绝） |
| `inject_activity` | `True` | 注入近期活动块（活跃项目、14 天逐日历史后衰减摘要至 180 天、任务事实、相关旧 episode）；需 `inject_memory` |
| `startup_recall_timeout_secs` | `1.0` | 新 dashboard 会话首条消息等待自身嵌入的秒数；钳制 [0,10] |
| `migrated` | `False` | 记忆是否已迁移到向量存储 |
| `provider`（子节） | `MemoryProviderConfig` | `mode="builtin"`、`id=""`、`timeout_secs=3.0`（钳 0.5..10）、`switched_at=0.0`、`stop_learning_ack=False`（180-248）；只由 `PUT /api/memory/provider` 写入，新会话生效 |
| `index`（子节） | `MemoryIndexConfig` | `mode="on"`、`backend="local"`、`exact_rows=20000`（131-177）；不可读一律回默认 `on` |

写入裁决总开关：`memory_writes_off_key()`（992-1004）返回拦截自动写入的键名——先查 `persistence_enabled` 再查 `writes_enabled`；`lesson_extraction_enabled(memory)`（1172-1180）= 自动写入开着 且 `lesson_extraction_enabled` 开。

### 1.3 命名 store 覆盖键（`MemoryStoreConfig`，1435-1477）

`owner_member_id=""`、`owner_member=""`、`former_owner=""`、`memory_version=1`（1=旧 V1，2=member V2）、`description=""`、`embedding_provider=""`（空=继承顶层，`enum=["", "llama_cpp"]`）、`provider_mode="inherit"`。

---

## 2. 编辑 / forget / restore 与 revision history（memory_edit.py）

### 2.1 常量与错误（memory_edit.py:27-39）

`MAX_BATCH_ROWS=10000`、`MAX_BATCH_BYTES=32*1024*1024`、`MAX_EXPLICIT_ROWS=500`、`PREVIEW_ROWS=25`、`PREVIEW_TTL=900`（秒）、`_MAX_SQLITE_INTEGER=2**63-1`（revision id 是 SQLite rowid）、`_KINDS={"all","fact","directive","episode"}`、`_PROTECTED_FIELDS={"repo_scope","scope","source","source_ref","derived_from","category"}`（内容编辑器不得改）、`BOX_MORE_THAN_DISCS`；错误类 `MemoryEditError(message, code, status)`（42-47）。

### 2.2 选择（selection）与操作（operation）

- 选择两种形态（`_selection`，236-260）：`{"items": [...]}` 显式 1–500 条，每条 `(kind,id,revision)`，`revision` 是记录当前内容 SHA-256（`_record`，305-309），重复拒绝；或 `{"query": {...}, "exclude": [...]}` 全部匹配（query 经 `_query` 115-149 校验：`q`≤2000 字符、`kind` 枚举、facets filters 白名单，`meaning` 只能与 `box` 搜索一起用）。
- 操作四种（`_operation`，263-302）：`forget`（软删除）；`set`（`value` 或 `text` 字段整体替换）；`replace_text`（`find`/`replacement` 各 ≤2000 字符、`match_case` 布尔）；`restore`（`revision_id` 1..2^63-1，指向 `memory_revisions` 的行）。

### 2.3 编辑前检查（`_after`，1282-1374）

- `set`/`restore` 前先对存储值重序列化检查（NaN/Infinity 的导入事实直接 409 `memory_record_unreadable`）。
- `_require_editable_record`（1118-1171）：`set` 前若存储源经脱敏器（`_redact_memory_field`）会变化，说明浏览器草稿是"显示形态"，拒绝整值替换（`memory_record_redacted` 409），只许 replace_text（服务端重写，显示文本永不入库）；记录上挂着的 pending proposal（`memory_revisions.status='conflict'` 且 `base_revision` 匹配）若同样被脱敏，也拒绝（`memory_proposal_redacted`）。
- `_is_shown_form`（1214-1236）：提交值等于当前显示形态（浏览器原样回传）→ 视为"无内容写入"，返回未改记录（`after == before`），既保全原值也让 resolution 簿记关闭冲突。
- `_PROTECTED_FIELDS` 在新旧 dict 间不等 → 报 "Identity, scope and provenance cannot be changed"。
- `set` 对已删除记录一律拒绝（`memory_record_removed`，只有 proposal 能救回）。
- `replace_text` 用 `re.escape(find)` 字面替换，递归跳过 protected 字段（`_replace`，1105-1115）。
- episode 新文本 10–2000 字符且不含注入标记（422）；fact 经 `store.validate_semantic(key, value, 1.0, "user_explicit")` 校验，错误 422。
- restore 值永远从 journal 读，不从浏览器读（`_restored_value`，1239-1279）：活动记录读 `status='accepted'` 快照；已删除记录只读仍 pending 的 `status='conflict' AND base_revision=?` proposal，且 restore 会带回记录（lesson 按存储整体恢复，1310-1312，`after["_restore"]=True`）。缺失/不可读快照分别 404/409。
- 已删除记录被救回前查身份唯一性 `_require_identity_free`（1174-1195）：`idx_memory_fact_identity` 部分唯一索引下另有活动记录持有同 (scope, subject, predicate) → 409 `memory_identity_taken`。

### 2.4 预览：原子、签名（preview_edit，1510-1553）

`preview_edit` 在 store 锁内跑 `_collect`（1377-1437）：

- `_collect` 重新枚举匹配行；显式选择要求每条记录的 `revision` 哈希与选择时一致，否则 409 `stale_memory_preview`；逐条累计 `matched` 与 JSON 字节并执行 `_check_selection_size`（1037-1043，超 10000 行或 32MiB → 413）。
- digest = SHA-256 串接每条 `(kind,id,revision)`；对 `set`/restore 还把当前 pending proposal 的行 id 编入 digest（1413-1419），防止评审期间新 proposal 被静默驳回。
- 结果 token = base64url(JSON{store, selection, operation, digest, expires}) + "." + HMAC-SHA256 签名（`_encode`，1440-1443）；`PREVIEW_TTL=900` 秒；分页请求只带签名 token + 25 行对齐的 offset（`_preview_offset`，1446-1459），重新 `_collect` 并比对 digest（1527-1533）。响应含 `matched_count/changed_count/unchanged_count/entries(before,after,operation)/preview_*`（1474-1507），`operation` 标签为 forget/resolve/restore/correct（1462-1471）。

### 2.5 应用与写入（apply_edit，1670-1720）

- `_decode`（1556-1576）：验 HMAC、`store` 归属、过期 → `expired_memory_preview` 409。
- 幂等回执：`receipt_key = "bulk_edit_receipt:" + sha256(token)`，存入 `memory_meta`；重复提交同一 token 直接回读上次结果（1672-1681）；过期（>PREVIEW_TTL）回执清理（1697-1701）。
- `BEGIN IMMEDIATE` 事务内重新 `_collect`、比对 digest，然后逐条 `_write`（1579-1667）：
  - forget：`UPDATE <relation> SET is_deleted = 1`（带 guard 子句）。
  - episode 更新：`text=?`、`embedding=NULL`、crew 谱系再 `source='user_explicit', updated_at=?`。
  - fact/lesson 更新：`value_json=?, confidence=1.0, source='user_explicit', updated_at=?, embedding=NULL, is_deleted=0`；crew 谱系救回已删行时清空归因（scope/surface/crew/session_key/derived_from），lesson 按 `_lesson_scope` 重投影 scope（1620-1627）。
  - 每条写 `memory_events` 一行（`event_type` = delete/forget/resolve/restore/correct，`source='user_explicit'`）。
  - 调 `memory_record_metadata.sync_record()`（1661-1667）在同一事务内记录 revision；`resolving`（`_resolution=True`，只关冲突不动内容）时 `force_revision=True`；V1 store 传 `limit_v1_history=True`。
- 提交后按变更的 kind 调 `store.invalidate_episode_content()` / `store.invalidate_semantic_content()`（1706-1719；事实编辑在本连接 UPDATE 不会移动 data_version，必须显式丢弃常驻评分快照）。

### 2.6 revision history（memory_record_metadata.py）

- 表结构（`_SCHEMA_OBJECTS`，158-200）：
  - `memory_record_meta(record_id PK, kind, revision, category, subject, predicate, scope, status, valid_from, valid_until, observed_at, source_ref, content_hash, email_addresses, updated_at)`；
  - `memory_revisions(id AUTOINCREMENT, record_id, revision, base_revision, status, operation, source, before_json, after_json, metadata_json, created_at)` + 索引 `idx_memory_revision_record(record_id, id)`；
  - `memory_record_incarnation(record_id PK, token)`（记录的"生命"token，见 §3）；
  - 部分唯一索引 `idx_memory_fact_identity(scope, subject, predicate) WHERE kind IN ('fact','directive') AND subject<>'' AND predicate<>'' AND status='active'`。
- `sync_record`（584-722）：无 commit/savepoint，与调用者的物理写同事务原子。`content_hash` = SHA-256（排除派生列 `_DERIVED={embedding,last_accessed_at,access_count,id,kind,metadata}` 与 `updated_at`，146-149）。相同内容重试不推进 revision（647-652），除非 `force_revision=True`。revision = 旧值+1，`base_revision = revision-1`，追加 `status='accepted'` 快照行（694-706）。记录从非 active 变 active 时 `_begin_life()`（691-693）：新生命配新随机 token（undelete 保留原生命）。member 库同事务维护 `memory_fts`（709-721）。
- `propose_conflict`（739-775）：不改当前事实，把提案存为 `status='conflict'`、`base_revision=当前 revision` 的行；按 `_proposed_change`（剔除 `_PROPOSAL_PROVENANCE={...,source,confidence,source_ref,observed_at}`，153）去重——consolidation 每会话换新 source 重提同一变更不产生重复行。
- 历史读取：`memory_edit.record_history()`（1081-1102）按 `record_id` 倒序分页，返回 `current_revision`。
- V1 历史上限：`V1_ACCEPTED_REVISION_LIMIT=20`（26）；`limit_v1_accepted_history`（551-581）只删超出部分的 accepted 快照，永不改 proposal 状态/当前元数据/递增 id。V2 保留全部 revision。
- 状态集 `_STATUSES={"active","superseded","expired","forgotten"}`（125）；有效窗口 `eligible()`（778-785）= active 且半开区间 `valid_from <= now < valid_until`。
- 对账（reconcile，810-1247）：触发器把可能改内容的 UPDATE/INSERT 记进 `memory_reconcile_dirty`，标记 `memory_reconcile_state(relation, version, layout)`；标记与触发器完好时增量只查 noted 行，否则全表扫描并回填元数据；写锁不等待（busy 时留给下次启动）。生命触发器（879-900）：状态变 active 时 `memory_record_life_note` 插入随机 token，兼容不写 token 的旧构建。

---

## 3. pinned memory（pinned_memory.py）

### 3.1 数据结构（pinned_memory.py:55-172）

- 存储位置：**transcript 元数据行**的字段 `FIELD="pinned_memories"`（56），值为 `{"store": <legacy store 名, "" = Global>, "pins": [...]}`。列表随 transcript 走（delete/restore/rotation/rewind），每次现读、永不缓存；读不出格式抛 `ReadError`（261-263），绝不当作空列表。
- `Pin`（124-152，frozen dataclass）：`kind`（`KINDS=("fact","directive","episode")`，58）、`id`、`incarnation`（pin 时该记录的"生命"token）、`pinned_at`（epoch 秒）、`said`（已给过哪些通知，`SAID_DELETED/SAID_REPLACED/SAID_EXPIRED`，71-74）、`by`（由哪个 starter chat pin 的，非空=worker 不能 unpin）。
- `Pins`（154-171）：`store` + 有序 `pins`（最老在前），提供 `find/without/with_pin`。
- incarnation 机制（memory_record_metadata.py:326-389 + pinned_memory.py:20-23）：同一 key 删除后重建，id 不变但 token 换新；pin 携带 token，`_settle` 里 `same_life` 不匹配即按"已删除"处理（703-704），绝不解析到新的无关值。`read_record`（512-546）一次锁内读行+元数据+token；tombstoned（`is_deleted` 且 status != `expired`）视作不存在；`expired` 记录仍发送但标 `expired`。

### 3.2 注入点（每轮？compaction 后？）

不是每轮注入；两个注入点：

1. **compaction/窗口重建后的首条 prompt**：`compaction_send()`（1151-1161，`context_assembly/turn.py:592` 调用）。`turn.py` 的 `pinned_block`（约 560-592）先按上下文组决定本次可携带的 kinds（lessons 组 → `LESSON_KINDS=frozenset({"directive"})`；memory 组 → `MEMORY_KINDS=frozenset({"fact","episode"})`），blocks_reads/无 kinds 时只 `remember_render()` 记录 kinds 不发送。
2. **回合中 compaction 后的 steer**：`midturn_text()`（1164-1174；`dashboard/chat_turn/session_events.py:227` 调用），只发送 `remember_render` 记录的、该次 prompt 构建本可携带的 kinds。

- `remember_render()`（1137-1141）把 kinds 存进程内 LRU（`_sessions`，`_SESSIONS_KEPT=512`，89/1103-1126）。
- 发送流程 `_send()`（1027-1066）：`chat_binding()` → `load()` → `_settle()` 解析每个 pin → 列表有变则 `save()` 写回并按 `said` 每种原因给一次聊天通知（`_say`，641-644；通知行 `NOTICE_KIND="pinned_memory_notice"`，role=card，64-69）→ `still_bound()` 再查一次 mode（1057-1058）→ 渲染（`render`，831-851：`[Kiro Crew pinned memory]` 前缀 + 每条 `- [<kind> <id>] <text>` + `[End of pinned memory]`）。
- 发送整条 lesson 时 `_stamp_sent()`（1069-1087）调 `injection_receipts.stamp_unreceipted(store)`，让 dream 的 `retire_unused` 不把被 pin 的 lesson 当作 30 天未用（因为 compaction prompt 会把它从有回执的 ranked 块里排除）。
- 发送的文本经 `_scrubbed()`（487-500）：`_redact_memory_field` 脱敏 + 结构标记中和 + pinned-memory 帧中和；fact 以 `key: value`、lesson 为规则文本+`(scope: ...)`、episode 原文（`_value_text`/`entry_text`，471-498）。
- mode 判定唯一入口 `effective_mode()`（174-199）：config 的 `config.json`/`config.local.json` 读不出或 `memory` 节被降级重建 → `off`；否则 `pinned_memory_mode_from()`。`configured_mode()`（202-216）经 `load_memo.memoized` 读活跃配置，异常按 `off`。
- 绑定 `chat_binding()`（959-992）：仅支持 `dashboard:` 前缀的普通聊天/bot 聊天/bot 工作聊天；channel 聊天（Slack 等）、transcript 首行非元数据行、store 不能判定（execution record 与 transcript `memory_store` 不一致）、provider `replaces` 该 store 的（`memory_provider.chokepoints.session_route`）一律 `Refused(reason)`。`_mode_and_link`（933-956）取 metadata/execution/live source 三方 memory_mode 的最严者；`temporary` 拒绝（incognito 可列/pin/unpin 已存记忆但不保存）。

### 3.3 pin / unpin 数据流（dashboard/handlers/pinned_memory.py）

- 路由 op：`_OPS=("list","pin","unpin","remember_and_pin")`（36）；对 worker 聊天 starter 限 `("list","pin","unpin")`（38）。`remember_and_pin` 让 agent 在一次调用里保存新 lesson 并 pin 它（667 起）。自动 pin 入口 `pin_lesson()`（234）构造 `{"op":"pin","kind":"directive","id":key}` 走同一路径。
- 写入用 CAS：`save()`（384-429）调 `log.update_metadata_if()`，`_accept` 校验"线上行仍等于 before、guard 通过、`still_bound()` 通过"，并按 `check_room` 检查行大小；transcript 不存在（require_existing=True）永不重建，被别的写者抢先则拒绝而非覆盖。行大小超限抛 `HeaderFull`（344-345）。
- pin 前尺寸检查：`measure()`（788-798）以与发送相同的 `_settle()` 计算下一个块将占字符数与将被裁掉的自有 pins；路由用 `room_for_one_more()`（363-368，探针 Pin 按 id 256 字符 + token 64 字符估大小）检查元数据行容量（`HEADER_MAX_BYTES = 56*1024`，84，= 64KiB transcript header 上限减 8KiB 其他字段）。放不下时 `newest_that_fit_header()`（371-381）按最新优先保留、fork 时同样裁剪。

### 3.4 预算 30000 的裁剪规则

- `HARD_CHARS = 30_000`（80）：整块的硬上限（依据：37,000 字符规则预算之下，约等于 40 条 p90 长度 688 字符的人物 taught 规则）。pin 数量本身无上限，每条整发。
- `_fit()`（767-785）：按"starter 的 pin 优先（worker 无法 unpin 它们）→ 最新 pinned 优先 → 同刻列表靠后者优先"排序，贪心装填 `chars + len(record.text) <= HARD_CHARS`；装不下的进 `left_out`。同样的 pins+文本永远得到同样的切分。
- 裁掉的部分只对 agent 展示：块尾 `_LEFT_OUT_LINE`（111-115）列出最多 `_LEFT_OUT_NAMED=10` 个（每条引文 `_LEFT_OUT_QUOTE=40` 字符），其余计数，并要求 agent unpin 不需要的（starter 的 pin 不列，render 里也过滤，843-845）。人看不到这条线。
- 发送前 `still_bound()` 失败 → 整块不发送（1057-1058）；被裁掉的 pin 仍留在 ranked lessons 块中正常排名（1059 注释）。
- 每次发送后 `_measured()`（1090-1100）把块大小与 left-out 名单交给 `pinned_memory_upkeep` 维护"该 unpin 了吗"的提醒（follow-up turn 的 intro/reminder 由 `pinned_upkeep_parts`，turn.py:595-645 注入）。

### 3.5 自动 pin lesson（dashboard/handlers/cron_lesson_autopin.py）

`memory.pinned_memory` 开启时，**人物在本聊天中亲自教授的 lesson** 自动 pin 到该聊天，compaction 后整条回放，agent 无需自行决定 pin。`maybe_pin()`（79-124）走 pin 路由自身路径（锁、binding、mode、尺寸检查、"Pinned:" 聊天行），仅当全部成立才请求：

1. 请求是 agent 自己的 `learn_add`（`internal_auth` 为真、transport 证明的 session key），且不是 `remember_and_pin`（后者自带 pin）；
2. 该 turn 里有"人"：冻结 opener（`slot._turn_row`）被 `memory_origin_gate.classify_turn` 判为 human，或人的一条消息被 steer 进该 turn 且已被 turn 读到（`consumed`；worker 交接、nudge、cron wake、其他会话的消息都不算）；
3. lesson 确实按 key 存入 store（本次写入的行，或已存完全相同规则的 `match_key`——精确重复；包含/相似于已存行的 lesson 不 pin，因为那行可能说的相反）；
4. 那条已存行是常驻规则（`applies` 未写或 `always`，`_STANDING=("unstated","always")`，33-34，直接从行上读）；`on_topic` finding 不进 always-sent 块。

返回 pin 路由结果（`pinned` / `already_pinned` / 拒绝原因）；异常时返回 `"failed"`（lesson 已保存，pin 失败不回滚）。

### 3.6 lesson 更替的跟随

`_settle()`（689-753）：被新 lesson 取代（superseded）的 pinned lesson 沿 `memory_events` 的 delete 事件 `new_value.superseded_by` 链追到活的后继（`_live_successor`，816-828，环检测）；pin 移到后继（`SAID_REPLACED` 通知一次），starter 的 `by` 标记随规则移动（728）；若后继已被 pin 且生命一致，旧 pin 静默移除。已删除的 pin 给一次 `SAID_DELETED` 通知并移除。

---

## 4. 写审计（memory_audit.py）与写入裁决（memory_verdicts.py、memory_kind_routing.py）

### 4.1 审计日志（memory_audit.py）

审计页就是 `memory_events` 表的过滤视图（docstring，1-11）：**每一行是 store 记录或拒绝的一次写入**。行字段：`event_type, memory_type, memory_key, old_value, new_value, source, created_at`。kind 由 SQL 派生（25-28）：`episodic`→episode、`lesson.*` 键→directive、其余→fact；source 按 `<prefix>:<id>` 的前缀归组（29-33，空 source 记为 `SOURCE_UNKNOWN`）。页面按 event/kind/source 过滤、键与两个值 LIKE 搜索、时间范围（`since`/`until`，`created_at` 前 26 字符 UTC 比较）、排序分页（115-150），`facets` 用排除本组的其余过滤器做精确计数。**行在这里永不删除**。

谁写 `memory_events`：
- 所有者编辑路径 `memory_edit._write`（1638-1650）：event_type ∈ delete/forget/resolve/restore/correct，source=`user_explicit`。
- kind routing 的 enforce 拒绝（memory_kind_routing.py `_audit_refusals`，591-611）：每个被拒绝的 `state` 项写一行 `SemanticRejectCode.WORK_STATE` 的 memory_events（new_value 为值文本前 200 字符，`_utf8_clean`）。条件：该 code 在 `vm._AUDITABLE_REJECT_CODES` 内。

### 4.2 写入裁决（memory_verdicts.py：agent 对记忆的评价，非拒绝日志）

- `memory_verdicts` 表（61-79）：`ident`（`memory_items.id` / episode id / `key:<key>`）、`rev`（`content_hash(row) + ":" + memory_record_meta.revision`，166-184——任何编辑包括 restore 都换版本）、helped/wrong 浮点和（按 `HALF_LIFE_DAYS=60.0` 半衰期衰减，41/334-340）、`helped_n`、时间戳、`last_verdict/last_day/replaced_by`。
- 唯一写入者 `memory_rate`（docstring 3-5）；每记忆每日 UTC 一票，例外：同日 `wrong` 撤销同日 `helped`（`_apply`，351-410，`CHANGED`）；版本不匹配的旧行清零重计。`wrong` 可带 `replaced_by` 指针，被指记忆在其自身日额度下加一票 helped（481-485）。
- 版本显示：`version()`（271-285）用 store 私钥（`memory_verdict_key` 表随机 32B，190-196）HMAC 出 4 hex（`VERSION_CHARS=4`），随 recall 行以 `[memory:<id>@ab12]` 展示；rate 时版本不符返回 `STALE`。
- recall 回复带 rate 提示的会话占比 50%（`show_hint` 按 session_key sha256 首字节奇偶，89-96）。此表 Phase 1 不参与排名。

### 4.3 kind routing 写前裁决（memory_kind_routing.py）

- 模式（docstring 26-43）：`off` 不调用、忽略 tag；`enforce`（默认）在写前发一次小标注调用（`label_enforce_kinds`，376-415），只给 routed 项的 key/value（`label_prompt`，307-326；值截断 `SAMPLE_VALUE_CHARS=200`），规则为 `ENFORCE_KIND_RULES`（137-139，fact/event/state 定义 + `WIDER_STATE_RULES` + `MIXED_ITEM_RULE`）；`state` 项不写（audit 见 §4.1），fact/event 照写为 fact；标注缺失/未知读作 fact（`item_kind`，167-174）。标注调用失败/超时/超 token（`LABEL_INPUT_TOKENS=3000`、`LABEL_TIMEOUT_SECS=120`，98-100）抛 `KindLabelUnavailable`，该 pass 不写 routed 项（`without_routed`，418-434）。
- 路由范围：`is_routed`（177-194）= `project.*` 的 create/update（合法 key 形状）；`lesson.*`、delete、`pref.*`/`user.*`（后者归 `memory_pref_kind_routing`）不路由；consolidation 写入从不带 `source="user_explicit"`，用户自述写入到不了这里。
- 调用点：两条 consolidation 写路径都在 `_withhold_unseen_deletes` 之后对模型答案调 `route_consolidation_by_kind()`（262-284），只读前 `_MAX_SEMANTIC_PER_CONSOLIDATION` 项。
- 有界日志：每 store 的 `memory_meta`，`memory_kind_log:counts:<day>` 按 mode/kind 计数（`_bump_counts`，535-559），行保留 `COUNTER_DAYS_KEPT=400` 天；样本上限 `SAMPLES_PER_DAY=150`、`SAMPLES_TOTAL=2000`、`SAMPLE_BYTES_CAP=1_000_000`（88-90，dream 与 shadow 日志共享）。

---

## 5. dream 清理 pass（memory_dream.py + memory_dream_retire.py，propose 模式概要）

### 5.1 触发与门（memory_dream.py:13-20, 172-186, 1290-1307, 1741-1844）

`memory.dream` 选模式：`off`（默认）不调度不读 store；`propose` 在**没有任何人在等待的 chat turn 运行时**（`person_turn_running`，1691-1708，探测 turn census 与排队消息，探测失败按忙）执行。自动运行的四个门全要满足：距上次完成 run ≥ `MIN_HOURS_BETWEEN_RUNS=24` 小时且（水位后新 lesson ≥ `MIN_NEW_LESSONS=20` 或新 episode 会话 ≥ `MIN_NEW_SESSIONS=5`）；今天（UTC）还没自动跑过；无人在等的 turn 在跑；host 锁文件 `LOCK_FILE="memory-dream.lock"`（data home 下，`HostLock`，1657-1681）空闲。`kirocrew memory dream run` 写请求文件 `REQUEST_FILE`，gateway 下一次 memory repair 访问时跳过门 1、2（仍需 3、4）。gateway 修循环每 `CHECK_EVERY_SECS=300` 秒重查一次门；`memory.writes_enabled` 或 `persistence_enabled` 关时整个 pass 不启动（`_visit_wanted`，1839）。

### 5.2 一次 run 的行为（run_store，1320-1461）

- 水位游标 `(updated_at, key)`：一次读最多 `ROWS_PER_RUN=2500` 行（积压分多 run 消化），批 `BATCH_ROWS=50`；chat turn 开始或 `RUN_SECONDS=600` 到点即在下批边界停。只有模型步骤花 token，一次 run 上限 `MODEL_INPUT_TOKENS=20_000`（成对 prompt 放不进剩余 token 就提前停，下个 run 再问）。
- 候选发现纯代码（`find_candidates`，534-622），kind 十种（199-220）：`exact_copy`/`near_duplicate`（`leader_fold` 折叠：文本相同或余弦 ≥ `SAME_ITEM_COSINE`，leader 保留、folded 行拟 retire）、`uncertain_merge`（同 scope/tier 余弦 `UNCERTAIN_LOW=0.90`..0.95 的 leader 对，交模型写一句合并语，≤`MERGED_CHARS_CAP=600` 字符）、`work_state`（`memory_dream_work_state.is_work_state`：key 命名 PR/issue/CI/branch/SHA/状态/下一步/worktree 且值无持久结论）、`numbered_family`（仅数字不同的 project.* 键分组）、`legacy_tier`（agent 推断的 L3 在 rule 层，拟移到 `on_topic`）、`mislabeled_l1`（cutoff `MISLABEL_BEFORE=2026-09-10` 前被标 `user_explicit` 的 lesson，拟改 `source: consolidation` + `applies: on_topic`）、`topic_cluster`（平均连接聚类 ≥ `CLUSTER_MIN_SIZE=3`，floor `CLUSTER_COSINE=0.80`；均值 ≥ `CLUSTER_SURE=0.88` 纯代码列出，否则问模型）、`skillify`（≥`SKILLIFY_MIN_SIZE=5` 行且 ≥60% 是过程性规则，拟转 skill 后 retire 集群）、`retire_unused`（见下）。
- **所有 L1（`source=user_explicit`）与 L2（带 `user_quote`）行受保护**（`Row.protected`，361-365）：候选不 fold、不进 merge 对；模型 prompt 只引用非保护行（`_judge_cluster`，1501-1547）。
- 纯代码 gate（`gate`，861-911）拒绝：引用未读 id（`unread_id`）、已删行（`not_live`）、会改受保护行（`protected_row`；`mislabeled_l1` 是唯一例外且仅限该规则仍成立的行）、合并句含源文本没有的内容词（`new_content_word`）、行已被其他 proposal 持有（`row_in_another_proposal`）、引用模型未见组外行（`outside_model_group`）、空合并句、超字节上限（`too_large`）、retire 的是安全规则（`safety_rule`）。每次拒绝按 reason 计数并记 id（Receipt，949-985）。
- `retire_unused`（memory_dream_retire.py）：30 天（`RETIRE_IDLE_DAYS=30`）内 injection receipts 未提到过的 on-topic/legacy 经验（不在 lesson/finding/turn 块、recall 结果、learn_add 重教里），持牌条件：非安全规则（`is_safety_rule`，78-89：禁止/守卫动词 + 危险词正则）、receipts 覆盖整个 30 天跨度（含 dream 连续开启时长 `OBSERVING_FILE`，299-308）、行创建与最后编辑都在 30 天前、每 run 上限 `RETIRE_PER_RUN=100`。
- **持久化（propose 模式只写 `memory_meta`，绝不写任何 `semantic_memory` 行）**（`persist`，1169-1284）：先 `recheck()`（1031-1135）复核在列 proposal（行被删/被改/已受保护/今日规则不再成立 → 丢弃，`DROP_GONE/CHANGED/PROTECTED/RULES`）；列表满（`PROPOSALS_CAP=500` 条或 kind-routing 字节上限）时最老的早期 proposal 滚出腾位（`rolled_off`）；本轮自己的 proposal 填满则水位回退、`stopped="list_full"`。存 5 类键：`memory_dream:state`（水位、last_completed_at、last_auto_day、最近 `DECLINED_KEPT=200` 个被拒集群签名）、`memory_dream:proposals`（开放审批列表）、`memory_dream:runs`（最近 `RUNS_KEPT=30` 个 run 回执）、`memory_dream:ids:<day>`（每天 ≤500 条，各 proposal 拟改的 key，供 shadow report 回放）、`memory_dream:counts:<day>`（计数，按 kind-routing `COUNTER_DAYS_KEPT=400` 天裁剪）。
- 审批列表由 `kirocrew memory dream list` 读（`read_list`，1908-1915）；模型调用走 consolidation 模型（`_consolidation_merge`，1885-1902，私有 store 用自己的 consolidation session）。
- 附：`memory_dream_tier`（`memory_dream_tier.py`，被 1412/1614 引用）处理 merge 被拒后对 pair 各行单独的 tier 提议与 `tier_held`（开放 legacy_tier proposal 占住的行可参与 merge）。

---

## 6. 启动 admission（memory_startup.py：bounded startup）

该模块是**单个 gateway 进程内的延迟恢复栅栏**，不是跨进程 store 锁（docstring 1-9）：普通 CLI/store 构造不激活；gateway 在接线服务前 `MemoryStartup.begin()` 关闭内存栅栏，在就绪边界发布一个 tracked task，由被授权的 worker（`worker()` 上下文管理器只认一个线程 id，63-77）执行 restore 与 store 初始化；agent turn 的准入与 memory 后台服务等待该 task。

规则：

- `MemoryStartup.begin()`（54-61）：同时只允许一个激活实例，否则 `MemoryStartupUnavailable`。
- 状态：`ready` / `stopped` / 全局 `error` / 每 store 的 `store_errors` + `store_remedies`（`fail_store`，91-101，错误保留到 gateway 重启）。
- `require_memory_prepared()`（170-188）：worker 线程自身放行；全局 `error` → "Memory recovery failed: …"；`stopped` → "Memory startup is stopping"；未 ready → "Memory is being restored and prepared…"。
- **有界等待**（`wait_for_memory_prepared`，210-270）：
  - `bounded=True`（后台/服务准入）：预算 `MEMORY_ADMISSION_WAIT_SECONDS = 30.0`（24）。task 未发布则每 0.1s（`_TASK_PUBLICATION_POLL_SECONDS`，201）轮询发布点；超时抛 "The gateway is still starting (restoring sessions). Retry shortly. This message did not start an agent."；task 已发布则 `asyncio.wait_for(shield(task), left)`，超时抛 "Memory preparation is still running. Retry shortly… This message did not start an agent."。
  - `bounded=False`（用户在看的 chat turn）：预算 `MEMORY_PREPARATION_DEADLINE_SECONDS = 1800.0`（36，最后手段兜底，仅破除永久挂起，不是性能预算）+ `_UNBOUNDED_WAIT_MARGIN_SECONDS = 60`；等待期间每 `_FENCE_RECHECK_SECONDS = 1.0` 秒（204）重查栅栏，worker 把挂起记成失败则提前结束。
  - 最后都再过一次 `require_memory_prepared()`（把 worker 记录的结构性失败变成错误）。
- 每 store 打开前的门槛 `require_memory_ready(store)`（306-316）：先过总栅栏，再查该 store 的启动错误与 remedy；`damaged_database_remedy()`（118-137）对损坏的 `memory.db` 给出复制+改名建议且**文件原地不动**（是否挪走是用户决定）；`exit_if_memory_db_damaged()`（140-156）在 `kirocrew memory`/`learn` CLI 边界打印并 exit 1。
- 查询助手：`memory_prepared()`（不抛布尔）、`memory_startup_preparing()`（279-287）、`memory_store_startup_error()`（290-293，无活跃栅栏也提供 owner 诊断）、`memory_restore_startup_status()`（296-303，向 journals 补充 `activation_failed/restore_error/restart_required`）。

---

## 7. 关键常量速查（文件 + 行号区间）

| 常量 | 值 | 位置 |
|---|---|---|
| `STARTUP_RECALL_TIMEOUT_MAX_SECS` | 10.0 | memory_sections.py:35 |
| `HISTORY_IDLE_HOURS_MIN` | 0.5 | memory_sections.py:39 |
| `EXTRACTION_INSTRUCTIONS_MAX_CHARS` | 2000 | memory_sections.py:50 |
| `MEMORY_PROVIDER_TIMEOUT_DEFAULT_SECS / _MAX_SECS` | 3.0 / 10.0 | memory_sections.py:121-122 |
| `MEMORY_INDEX_EXACT_ROWS_DEFAULT` | 20000 | memory_sections.py:127 |
| `MAX_BATCH_ROWS / MAX_BATCH_BYTES / MAX_EXPLICIT_ROWS` | 10000 / 32MiB / 500 | memory_edit.py:27-29 |
| `PREVIEW_ROWS / PREVIEW_TTL` | 25 / 900s | memory_edit.py:30-31 |
| `_PROTECTED_FIELDS` | 6 字段 | memory_edit.py:35 |
| `_SCAN_PROBE_ROWS / _SCAN_SLOW_SECS / _PACKED_ROWS_CHUNK / _PACKED_ROWS_MIN_SQLITE` | 256 / 0.1s / 2000 / (3,45,0) | memory_edit.py:533-542 |
| `_SUMMARY_CACHE_SIZE / _SUMMARY_CACHE_CHARS` | 4 / 32,000,000 字符 | memory_edit.py:711-714 |
| `V1_ACCEPTED_REVISION_LIMIT` | 20 | memory_record_metadata.py:26 |
| `_DIRTY_KEEP` | 500 | memory_record_metadata.py:1054 |
| `FIELD / KINDS / HARD_CHARS / HEADER_MAX_BYTES / _SESSIONS_KEPT` | `pinned_memories` / 3 kinds / 30000 / 56KiB / 512 | pinned_memory.py:56-89 |
| `_LEFT_OUT_QUOTE / _LEFT_OUT_NAMED / _NOTICE_QUOTE` | 40 / 10 / 80 | pinned_memory.py:117, 121, 638 |
| `PINNED_MEMORY_PREFIX / _END` | `[Kiro Crew pinned memory]` / `[End of pinned memory]` | pinned_memory.py:76-77 |
| `MEMORY_ADMISSION_WAIT_SECONDS` | 30.0 | memory_startup.py:24 |
| `MEMORY_PREPARATION_DEADLINE_SECONDS` | 1800.0 | memory_startup.py:36 |
| `_TASK_PUBLICATION_POLL_SECONDS / _FENCE_RECHECK_SECONDS / _UNBOUNDED_WAIT_MARGIN_SECONDS` | 0.1 / 1.0 / 60 | memory_startup.py:201-207 |
| `LABEL_INPUT_TOKENS / LABEL_TIMEOUT_SECS` | 3000 / 120s | memory_kind_routing.py:98-100 |
| `SAMPLES_PER_DAY / SAMPLES_TOTAL / SAMPLE_BYTES_CAP / COUNTER_DAYS_KEPT` | 150 / 2000 / 1,000,000 / 400 天 | memory_kind_routing.py:88-93 |
| `HALF_LIFE_DAYS`（verdicts） | 60.0 | memory_verdicts.py:41 |
| `VERSION_CHARS` | 4 | memory_verdicts.py:50 |
| `MIN_HOURS_BETWEEN_RUNS / MIN_NEW_LESSONS / MIN_NEW_SESSIONS` | 24 / 20 / 5 | memory_dream.py:172-174 |
| `ROWS_PER_RUN / BATCH_ROWS / RUN_SECONDS / MODEL_INPUT_TOKENS` | 2500 / 50 / 600s / 20000 | memory_dream.py:179-182 |
| `UNCERTAIN_LOW / CHECK_EVERY_SECS` | 0.90 / 300s | memory_dream.py:183, 185 |
| `PROPOSALS_CAP / RUNS_KEPT / REFUSED_IDS_PER_RUN / MERGED_CHARS_CAP` | 500 / 30 / 50 / 600 | memory_dream.py:187-191 |
| `CLUSTER_COSINE / CLUSTER_SURE / CLUSTER_MIN_SIZE / CLUSTER_POOL_CAP` | 0.80 / 0.88 / 3 / 2000 | memory_dream.py:226-235 |
| `SKILLIFY_MIN_SIZE / SKILLIFY_SHARE` | 5 / 0.6 | memory_dream.py:238-239 |
| `MISLABEL_BEFORE` | 2026-09-10 UTC | memory_dream.py:303 |
| `RETIRE_IDLE_DAYS / RETIRE_PER_RUN` | 30 天 / 100 | memory_dream_retire.py:44-48 |
| `IDS_PER_DAY / DECLINED_KEPT` | 500 / 200 | memory_dream.py:272, 245 |

---

## 8. 其余必读文件简记

- **memory_usage.py**（V2 召回使用统计）：`memory_usage(ident PK, last_used_at, uses)`（50-53），派生表，首次写入时建。Recall 本身不写：ids 经 ContextVar `collect()/note()` 收集，`keep()`（160-168）按 memory_mode 过滤（incognito/temporary 不记）后交给 `recall_pool._queue_touches` 缓冲，`record()`（69-82）一次事务批量 UPSERT（累加 `uses`）。`untracked()`（128-138）让非"agent 使用"的读（Crew API recall、dashboard 预览）不计数。
- **memory_verdicts.py**：见 §4.2。
- **memory_audit.py**：见 §4.1。

---

## 9. 复现要点清单（面向另一平台移植）

1. 配置：`memory.*` 字段全部 dataclass 默认值驱动；未知枚举值一律回落字段默认；`shadow` 在 `SHADOW_RETIRED_STAGES` 中的 7 个阶段读作 `enforce`。
2. 编辑流：preview（HMAC 签名 token，25 行分页，900s TTL，digest 含 revision 与 pending proposal ids）→ apply（`BEGIN IMMEDIATE`，CAS 重验 digest，幂等回执表）→ 每条写 `memory_events` + `sync_record` revision → 使 episode/semantic 内容缓存失效。
3. revision：`memory_revisions` append-only，`revision`/`base_revision`/`status(accepted|conflict)/operation`；conflict 行即 pending proposal；V1 accepted 历史上限 20，V2 全保留。
4. pinned memory：pin 列表存 transcript 元数据行（56KiB 上限），记录 incarnation token；块预算 30000 字符，starter pin 优先、最新优先贪心装填；只在 compaction 后首 prompt 与回合中 compaction steer 两处注入；person-taught 常驻 lesson 自动 pin。
5. dream：`propose` 模式离线、bounded（2500 行/600s/20k token/run/每天一次/主机锁/无人 turn），纯代码候选 + 仅对 uncertain 带调模型 + 纯代码 gate，只写 `memory_meta` 审批列表，绝不直接改记忆行。
6. 启动：单进程恢复栅栏；后台准入等 30s 后给出可重试错误；用户 turn 最长 1800s+60s；每 store 打开前查 store 级失败与 remedy。

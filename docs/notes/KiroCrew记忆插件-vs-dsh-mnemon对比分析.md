# KiroCrew 记忆插件 vs dsh-mnemon — 对比分析

> 分析日期：2026-12-30。对照对象：dsh-mnemon v1.0.10（源码级研读，未实机安装）与本文系列的主角 dsh-kirocrew-memory v1.1.0（本机实机运行）。
> 依据：两份源码级附录 [附录-核心机制分析](KiroCrew记忆插件-vs-dsh-mnemon-附录-核心机制分析.md)、[附录-生态与工程化](KiroCrew记忆插件-vs-dsh-mnemon-附录-生态与工程化.md)（含 文件:行号 证据），及本插件仓库实测。
> 相关文档：[README](KiroCrew记忆插件-README.md) · [设计文档](KiroCrew记忆插件-设计文档.md) · [记忆机制分析](KiroCrew记忆插件-记忆机制分析.md) · [特性介绍](KiroCrew记忆插件-特性介绍.md)

---

## 1. 一句话结论

**两者不是同一物种**：dsh-mnemon 是一个"可组合的记忆平台"（Source/Strategy/View 三段式 + 9 种存储提供方 + 技能进化 + 多机同步），工程化成熟度远超本插件；dsh-kirocrew-memory 是对 KiroCrew 记忆**机制本身**的忠实移植，在记忆科学的几个关键点上（时间衰减、写入侧置信度门控、来源门控、LLM 整合引擎）做得比 dsh-mnemon 深。选哪个取决于你要"记忆平台"还是"KiroCrew 的记忆行为"。

## 2. 两个项目是什么

| | dsh-mnemon | dsh-kirocrew-memory（本插件） |
|---|---|---|
| 定位 | 可组合、视图化的上下文平台 | KiroCrew 0.19.0 记忆体系的忠实复刻 |
| 血统 | 原创设计（Spring-starter 式默认组合） | 源码级移植（常量/公式/提示词逐字对照，规格存 docs/research/） |
| 形态 | monorepo，18 个 npm 包，Starter 一次装全家 | 单包插件 + 可选模型文件/运行时 |
| 版本 / 状态 | v1.0.10，npm 已发布，80+ 个 release，适配 DSH 0.2.x→0.4.0 | v1.1.0，本机已部署运行，未发布 npm |
| 许可 | MIT | Apache-2.0（KiroCrew 出处已声明） |

## 3. 设计哲学对比（最本质的差异）

| | dsh-mnemon | 本插件 |
|---|---|---|
| 分层方式 | 层 = **Source 角色**（working-context / narrative / durable-evidence），Source 是可插拔插件，可整层替换 | 层 = **固定六类**（KiroCrew 定义），行为内聚在插件里 |
| 组合方式 | Strategy 纯函数合成每轮不可变 View；Core 校验；扩展件占槽（selection/projection/capture） | 无组合概念；行为固定，靠配置开关微调 |
| 提供方 | Provider SDK（声明式能力清单 + 私有子 Fiber），9 个官方后端：Mnemon Native（本地 CLI）、Holographic（本地 JSON）、ByteRover（查询型）、OpenViking/Honcho/Mem0/Hindsight/RetainDB/Supermemory（可自托管 HTTP） | 绑死一个模型文件（Qwen3-Embedding-0.6B），无提供方概念 |
| 注入哲学 | 检索是**显式工具调用**（每轮硬预算：recall ≤2 次、document search ≤1 次、字符上限），未命中明确告知"空 ≠ 没有" | 召回结果**直接写入上下文块**（会话启动块 + 每会话一次 episodic），模型无需主动调用 |
| 事实源 | 单一事实源 + 确定性派生投影（memories.json → USER.md/MEMORY.md，可修复） | SQLite 与 markdown 平级存储 |
| 可见性 | **turn memory bar**（每轮回复下列出读/写了什么，一键打开）+ Memory System 图谱 + Ask Agent 带引用 | 管理面板按层审核 + 审计流水（无图谱、无 per-turn 条） |

## 4. 记忆模型对比

| 维度 | dsh-mnemon | 本插件 |
|---|---|---|
| 常驻层 | Runtime Memory：USER.md（画像）+ MEMORY.md（工作事实），target=user/memory，importance 三档，可按 git branch 限定投影 | preferences.md + projects.md + `pref.*` 事实 + 教训双层块；预算沿 KiroCrew（37,000/12,700/6,400/26,600 字符等） |
| 按需层 | Project Documents（markdown 长文，冷热归档）+ Memory Spaces（图结构洞察） | semantic 键值事实 + episodic 片段（时间衰减 + MMR） |
| 存储 | 统一根：memories.json（唯一事实源）+ index.json + 每 space 一个 mnemon.db（SQLite：insights/edges/oplog/embedding） | 单 memory.db（semantic/episodic/events/meta/revisions/pinned/fts）+ memory/*.md |
| 图能力 | ✅ 4 类边（temporal/semantic/causal/entity）+ entity 索引 + related 遍历 | ❌ 无 |
| 时间衰减 | ❌ 无衰减公式（只有年龄注解、importance 排序、访问列） | ✅ episodic `e^(−0.03·days)` + importance 权重 + 10,000 容量按重要性淘汰 |
| 教训机制 | 无专门对应物（runtime 条目带 importance，无规则/参考之分，无 NOT 子句，无三级去重） | ✅ lesson.<md5>、substring/topic≥0.5/cosine>0.85 三级去重、always/on_topic 层级、用户亲授永不被折叠 |

## 5. 写入、巩固与治理

| 机制 | dsh-mnemon | 本插件 |
|---|---|---|
| 写入工具 | 16 个 `mnemon_*` 工具（细粒度：view_route/view_action/remember/link/forget/body 管理等） | 8 个工具（较粗粒度） |
| 写入质量 | prompt 捕获过滤（跳过猜测/进度/秘密）+ **人工审批**（confirmWrites 转 ask）+ 委派子代理写 + receipt | **置信度门控 0.8**（幻觉事实拒收）+ **冲突阶梯**（用户显式永远胜、0.1 精确差值）+ **来源门控**（无人发言不写个人画像、教训降级）+ **kind routing**（瞬态状态剔除）+ 未见 key 禁删 |
| 自动巩固 | idle review（score-based dirty-admitted，静默子代理，限流/水印齐备；**不能 forget、只建新文档**） | 双路径整合引擎：30 消息 prefs 路径 + 3h 空闲 history 路径，LLM 抽取（semantic≤20/episodic≤10/lessons≤10），5 次尝试预算 + 指数退避 |
| 去重 | 全文/唯一子串匹配 | substring + topic≥0.5 + cosine>0.85 三级 + 用户亲授 authority 否决 |
| 超限治理 | 70% 压缩 + 溢出归档进 Memory Space；pinned 每 target 1,536 字符强保留 | 10,000 容量按"重要性升序+最旧"墓碑淘汰；历史 365 天物理删除 |

**这一节是本插件最有优势的地方**：dsh-mnemon 防幻觉主要靠"人审批 + 提示词过滤"，读取侧做质量分档（0.25/0.6）；本插件把质量门控放在**写入侧**（置信度/来源/状态过滤/禁删幻觉 key），并有**时间衰减**让长期库优雅遗忘——这些在 dsh-mnemon 中没有对应物。

## 6. 检索对比

| | dsh-mnemon | 本插件 |
|---|---|---|
| 词法 | 自研 BM25（k1≈1.2、b=0.75、IDF×2.2、汉字 bigram），三来源交织合并，≤5 条/1,600 字符注入 | 混合检索 keyword 半区（key 词 3 分/value 词 1 分，÷10 归一）+ FTS5 |
| 向量 | 外部 Ollama `nomic-embed-text`（默认）或任意 OpenAI 兼容端点，经 mnemon CLI；多空间 RRF `1/(60+rank)` 融合；分档门控 low<0.25 丢 / <0.6 medium / ≥0.6 high；strict/balanced/exhaustive 三策略 | 绑死 Qwen3-Embedding-0.6B 进程内；两阶段余弦闸（0.55/0.42）+ 衰减评分 + MMR λ=0.6 |
| 每轮预算 | 显式配额制（这是它"不淹没上下文"的核心手段） | cap 制（episodic 3,000 字符等），无调用次数限制 |
| 召回模式 | 6 工具按预算显式调用 | `memory_recall` 一工具六模式（含 words 缺词列表、exact identifier 报缺） |

## 7. 嵌入与部署

| | dsh-mnemon | 本插件 |
|---|---|---|
| 嵌入模型 | 无内置：默认 Ollama `nomic-embed-text`（外部服务），或任意端点；维度由模型决定 | 绑死 Qwen3-Embedding-0.6B（609MB GGUF，进程内 llama.cpp），**部署包 = 插件 + 一个模型文件** |
| 离线能力 | 核心零网络，但语义召回需要自备 Ollama/端点；多机同步走用户 GitHub 仓库（Device Flow OAuth + tombstone 防删除复活 + bigram 冲突调和） | 轻量版完全离线；完整版放两个目录即离线语义；无多机同步 |
| 跨语言 | 取决于所选模型 | 实测中↔英余弦 0.796 |

## 8. 工程化对比（差距最大的一节）

| | dsh-mnemon | 本插件 |
|---|---|---|
| 测试 | **158 个 spec**、e2e 实机 DSH、benchmark、perf 套件、Windows+Ubuntu CI | 29 项单元测试 + 冒烟 + 单机端到端 |
| 发布 | npm + GitHub Releases + changesets + 确定性构建校验 + 8 语言 | 本地 tgz，未发布 |
| 兼容性 | 维护 DSH 0.2.x→0.4.0 兼容矩阵 + 兼容性登记册 + 旧数据升级路径（v0.3.6 实证） | 单机单版本验证 |
| 文档 | 双语完整文档站（架构/指南/参考/操作/路线图） | README 双语 + DETAIL + DEPLOY + research 规格 |
| 生产加固 | 存储锁、legacy 会话修复、excluded workspaces、一次性 git mirror、0600 状态文件、写审批 | 基础（原子 CAS 写、注入筛查、认证门） |

## 9. 各自优劣势总结

### dsh-mnemon

**优势**：① 平台化可组合——Source/Strategy/扩展槽都是公共 SDK，换存储后端零成本；② 9 种提供方（含可自托管的云记忆服务）与多机同步（tombstone 调和）；③ 可见性行业级（turn memory bar、图谱、带引用的 Ask Agent）；④ 技能自进化子系统（review→draft→backtest→adopt + market）；⑤ 工程化成熟（158 spec、e2e、CI、双语文档站、兼容矩阵）；⑥ 每轮硬预算的检索纪律，上下文绝不失守。

**劣势**：① 无时间衰减——长期库只进不出（仅容量压缩+归档），陈旧事实与新事实同权重竞争；② 无写入侧质量门控——不拦截低置信度幻觉事实（靠人审批兜底），无来源门控（自动化会话可写入用户画像），无 kind routing；③ 无教训谱系（规则/参考不分、无 NOT 子句、无 cosine 去重）；④ 自动巩固较弱（idle review 只建新文档，无 LLM 深度抽取整合引擎）；⑤ 语义召回需自备 Ollama/端点，非零配置；⑥ 复杂度高（18 包、16 工具、多概念），上手与排障成本高。

### dsh-kirocrew-memory（本插件）

**优势**：① 记忆科学更深——时间衰减、置信度门控、冲突阶梯、来源门控、kind routing、教训三级去重与谱系，全部有测试钉住；② **整合引擎**是真正的自动记忆生长（双路径、LLM 深度抽取、防幻觉扣留），mnemon 的 idle review 只是其子集；③ 零配置离线语义嵌入（绑死 KiroCrew 同款 Qwen3 模型，部署即放置一个文件）；④ KiroCrew 行为对等（若目标就是"KiroCrew 的记忆"）；⑤ 单包轻量，概念少。

**劣势**：① 无组合性——Source/策略/存储全固定；② 无多机同步、无图能力、无 per-turn 可见性条；③ 工程化差距悬殊（测试规模、CI、npm 发布、兼容矩阵、双语文档站）；④ 16 工具 vs 8 工具的细粒度写操作；⑤ 单人单机设计，无团队/跨 agent 共享边界。

## 10. 选型建议

- **要平台、要同步、要技能进化、要团队/多机** → dsh-mnemon，没有悬念。
- **要 KiroCrew 的记忆行为**（衰减、教训谱系、防幻觉写入、自动整合深度），或**离线单机零配置**，或**想要一个能读懂全部源码的记忆插件** → 本插件。
- 两者不冲突：机制层可以互相借鉴（见下）。

## 11. 可互相借鉴的清单

**值得本插件借鉴（按价值排序）**：
1. turn memory bar——每轮读/写溯源 + 一键打开，可观测性的杀手锏
2. 每轮检索硬预算（次数 + 字符双限制）——比 cap 更强的上下文防淹手段
3. Git 同步备份（tombstone 调和思路）
4. 实体图谱层（在 semantic 之上加 edges/entity index）
5. 兼容性登记册与旧数据升级路径的工程纪律

**dsh-mnemon 可反向借鉴**：时间衰减、写入侧置信度/来源门控、kind routing、LLM 整合引擎、教训谱系。

## 12. 公平性说明

dsh-mnemon 的结论来自 v1.0.10 源码级研读（未实机运行，两份附录含 文件:行号 证据，个别处标"未验证"——如 mnemon CLI 内部的向量算法）；本插件的结论基于实机运行 + 29 项单测。两者迭代都很快，结论有时效性。

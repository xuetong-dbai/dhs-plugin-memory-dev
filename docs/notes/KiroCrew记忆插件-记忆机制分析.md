# KiroCrew 记忆插件 — 记忆机制分析

> 基于 KiroCrew 0.19.0 源码逐模块研读（2026-12-29 至 12-30），5 份转录规格存于插件仓库 `docs/research/`（每条结论带文件:行号）。
> 本笔记是机制拆解 + 本插件的对等性结论。
> 相关文档：[README](KiroCrew记忆插件-README.md) · [设计文档](KiroCrew记忆插件-设计文档.md) · [特性介绍](KiroCrew记忆插件-特性介绍.md)

---

## 1. 六层记忆与它们的关系

KiroCrew 的记忆不是单一存储，而是**六层各司其职、检索时合并**的体系：

| 层              | 存什么                                    | 生命周期               | 本质            |
| -------------- | -------------------------------------- | ------------------ | ------------- |
| Preferences    | 用户怎么工作（偏好规则）                           | 整合器**整体替换**（非追加）   | 注入时必须遵守的规则    |
| Projects       | 当前工作上下文                                | 同上                 | 工作背景          |
| Recent History | 每日做了什么                                 | 渲染三档衰减 + 365 天物理删除 | 事实记录（不许重新执行）  |
| Semantic       | 结构化键值事实（`pref.*`/`project.*`/`user.*`） | 永久，软删除             | 可检索证据         |
| Episodic       | 过去片段（10-2000 字符）                       | 衰减评分 + 10,000 容量淘汰 | 可检索书签         |
| Lessons        | 习得纠正（`lesson.<md5>`）                   | 永久，层级化             | **覆盖默认行为**的规则 |
|                |                                        |                    |               |

**冲突优先级**（设计核心）：Lessons(用户显式 1.0) > Semantic(用户显式) > Semantic(自动, 置信度≥0.8) > Prefs/Projects > Episodic > History。教训排最前因为它以独立的 `[Learned corrections]` 块注入且声明"覆盖默认行为"。

## 2. 写入侧的关键机制

- **置信度门控**：非用户显式写入需置信度 ≥ 0.8（提示词约定：1.0=用户原话，0.8-0.9=明确暗示，<0.8 拒收）。用户显式写入豁免且永远胜。
- **冲突阶梯**（V1）：现有行是用户显式 → 自动写入必拒；现有置信度高 ≥ 0.1（Decimal 精确比较）→ 拒；差距不足 → 新者胜。
- **教训三级去重**：substring（长胜短，whole-word 边界）→ topic overlap ≥ 0.5（**分母取较大集合**，防两词短规则吃掉长规则）→ cosine > 0.85。用户显式行拥有 authority 否决权；人的 NOT 子句永不丢。
- **来源门控**（默认 enforce）：span 内无人类 turn → `pref.*`/`user.*` 事实与 preferences.md 全部扣留；教训降级为 on_topic 且删 NOT 子句。防自动化（定时任务、心跳、其他会话消息）伪造对用户的画像。
- **kind routing**：`project.*` 写入前一次小标注调用，把瞬态状态（"PR 进行中"、"CI 跑着"）剔出长期记忆。

## 3. 检索侧的关键机制

- **语义混合**：`score = 0.6·cosine + 0.4·keyword`；keyword 侧 key 词计 3 分、value 词计 1 分、÷10 归一——key 命中权重高于正文命中。
- **情景两阶段**：先 raw cosine 闸（短文 0.55 / 长文>300 字符 0.42，在排序**前**剔除，防止旧但相关的被新但不相关的挤出）→ 再衰减评分 `cosine×(0.7+0.3·importance)×e^(−0.03·days)` → MMR（λ=0.6，Jaccard 多样性）重排。
- **历史三档衰减只是渲染衰减**：0-13 天全文 / 14-60 天首条+计数 / 61-180 天仅计数 / 181-364 天不渲染但磁盘保留 / 365+ 天物理删除。"衰减"不等于"删除"。
- **召回六模式**：words（缺词列表）/ meaning（嵌入）/ exact（11 种 identifier 形态 + 报缺）/ latest / browse（key 前缀）/ auto（lessons 先占 1/3 预算、facts 与 episodes 平分其余、16KiB 载荷封顶）。
- **注入防线**：所有记忆文本进 prompt 前过注入筛查（15 个模式 + 零宽字符解码 + tag 字符还原）与框架中和——记忆是 DATA 不是指令。

## 4. 整合（consolidation）双路径

这是 KiroCrew 记忆"自动生长"的引擎，两条路径**严格分离**：

| | Prefs 路径 | History 路径 |
|---|---|---|
| 触发 | 每 30 条消息 | 3h 空闲 / 会话结束 |
| 更新 | preferences.md、projects.md、semantic | history_entry、semantic、episodic、lessons、markdown |
| offset | 独立 `prefs_consolidated`，**永不推进 history marker** | 持久 marker + 子偏移 + 5 次尝试预算（900s→86400s 退避，超限放弃 span） |
| 抽取上限 | semantic ≤20（值 ≤2000 字符整条拒收） | episodic ≤10、lessons ≤10 |

提示词要求模型先看现有语义表（≤65,536 字符，PARTIAL 通告）再决定更新/删除；**模型没见过的 key 其 delete 被扣留**（防幻觉删除）。

## 5. 对等性结论（本插件 vs KiroCrew）

**对等**（公式/阈值/提示词逐字移植 + 单测钉住）：六层存储 schema、写入门控与冲突阶梯、三套衰减、去重、容量淘汰、召回模式结构、教训管线、整合双路径与触发器、pinned、审计、注入防线。

**有条件对等**：语义嵌入——绑死与 KiroCrew 相同的 Qwen3-Embedding-0.6B（llama.cpp 进程内），部署模型文件即对等（本机已实测：跨语言余弦 0.796 / 无关 0.27）；轻量部署退化为词法向量。

**有意适配**：episodic 每会话注入一次（对齐 V1）；整合缓冲由插件自维护（含工具调用行）；无 member 收据表（单进程门替代跨进程租约）。

**未覆盖**：多成员独立记忆库（Bot 隔离）、Dashboard 图谱/repeat-failures/dream、会话隐私模式（Incognito）。管理面由侧边栏面板替代（概览/事实/教训/情景/文档/历史/固定/审计）。

## 6. 移植时的踩坑记录

- `node:sqlite` 返回 BLOB 是 `Uint8Array` 非 `Buffer`，`readFloatLE` 直接崩 → 用 DataView 读
- 置信度差 0.1 的浮点比较：0.9−0.85 = 0.0500…04 会 round 成 0.1 造成误拒 → 整数百位比较（这正是 KiroCrew 用 Decimal 的原因）
- `apply()` 返回值会被加载器当 effect → 返回普通对象报 "Invalid effect"
- Config 需实现 Standard Schema 接口（`Config['~standard'].validate`），schemastery 本体对已安装 bundle 不可 import
- Facade 方法名遮蔽同名参数（`files()` 遮蔽 `files`）——函数声明提升的经典坑
- pwsh 对 UTF-8 文件做 `-replace | Set-Content` 会按 GBK 往返损坏非 ASCII → 一律用 write/edit 工具或显式 UTF8 IO

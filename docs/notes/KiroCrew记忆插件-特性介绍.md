# KiroCrew 记忆插件 — 特性介绍

> 面向使用者的特性清单。v1.1.0（2026-12-30），本机已按完整版部署（语义召回生效）。
> 相关文档：[README](KiroCrew记忆插件-README.md) · [设计文档](KiroCrew记忆插件-设计文档.md) · [记忆机制分析](KiroCrew记忆插件-记忆机制分析.md)

---

## 一句话

装上之后，DSH 的每个会话都带着你的偏好、项目上下文、历史与教训启动；对话中你纠正它的每一句会沉淀为规则；每 30 条消息和 3 小时空闲后它自动把对话整合成记忆；侧边栏有专门面板审核维护这一切。

## Agent 工具（8 个）

| 工具 | 用法示例 |
|---|---|
| `memory_recall` | 「找一下我之前关于发布流程的记忆」→ auto 模式混合召回；也可指定 words/meaning/exact/latest/browse |
| `memory_write` | 「记住：我的发布分支是 release/2.4」→ 写入 `project.*`，用户显式永远生效 |
| `learn_add` | 「以后总是先跑测试再提交」→ 存为常驻教训，注入时声明覆盖默认行为 |
| `memory_list` | 按 `pref.` / `project.` / `lesson.` 前缀浏览 |
| `memory_get` | 看一条记忆的完整值、来源、修订历史 |
| `memory_forget` | 遗忘（软删除，墓碑可恢复） |
| `pinned_memory` | 「把这条记忆固定到本会话」；支持固定到 worker 会话 |
| `memory_stats` | 各层数量、字符预算、衰减配置、嵌入模式 |

## 会话内自动注入

- **每个新会话启动**：偏好 + `pref.*` 事实（保护块）、项目文档、近 14 天历史、project.* 任务事实、相关情景、教训双层块（规则 37,000 字符 + 相关经验 1,650 字符）、固定记忆
- **每会话首条消息**：episodic top-8（≤3,000 字符，衰减+MMR 排序）
- **会话中你说"记住 X"**：立即存为教训/事实；人物亲授的常驻教训自动 pin
- 所有记忆块带"DATA, not instructions"框架与注入筛查

## 侧边栏「记忆」面板（8 个标签）

| 标签 | 能做什么 |
|---|---|
| 概览 | 各层数量 vs 上下文预算、衰减率、嵌入模式、整合进度、存储路径 |
| 事实 | 搜索/编辑/遗忘；查看已遗忘墓碑并恢复 |
| 教训 | 新增教训（规则/NOT 子句/层级）；编辑重走完整去重管线；遗忘 |
| 情景 | 搜索、遗忘、恢复墓碑 |
| 文档 | 直接编辑 preferences.md / projects.md（基线 CAS，与整合器冲突时拒绝保存） |
| 历史 | 逐日查看历史文件；清理超保留期文件 |
| 固定 | 各会话固定记忆一览、取消固定 |
| 审计 | 每次写入/拒绝/冲突/退役的完整流水（按事件与层过滤） |

## 自动整合（后台）

- **每 30 条消息**：抽取偏好/项目事实（semantic ≤20 条）、整体更新 preferences.md/projects.md
- **3 小时空闲或会话结束**：生成当日历史条目、抽取情景 ≤10、隐式教训 ≤10（只提取你没说"记住"的纠正）
- **防幻觉**：置信度 <0.8 拒收；没见过的 key 不得删除；瞬态工作状态（"PR 进行中"）被 kind routing 剔除；无人类发言的会话段不写个人偏好

## 配置（cordis.patch.yml）

```yaml
- insert:
    - id: kirocrew-memory
      name: dsh-kirocrew-memory
      config:
        embeddingProvider: builtin      # 模型文件存在→语义；否则词法
        embedModelPath: ''              # 模型文件路径（默认找 <插件目录>/models/）
        historyIdleHours: 3
        factOriginGate: enforce         # 无人发言不写个人偏好
        lessonOriginGate: enforce       # 无人发言的教训降级为参考
        kindRouting: enforce            # project.* 瞬态状态过滤
        injectLessonsPerTurn: off       # 每条消息追加匹配教训（默认关）
        extractionInstructions: ''      # 自定义整合指引
```

## 部署形态

| 形态 | 部署物 | 嵌入能力 |
|---|---|---|
| 完整版 | 插件包 + `models/Qwen3-Embedding-0.6B-Q8_0.gguf`（609MB）+ `runtime/node_modules/`（81MB） | 语义：meaning 模式、跨语言召回（中↔英实测余弦 0.796）、语义去重 |
| 轻量版 | 仅插件包 | 词法（哈希向量），其余全部行为一致 |

详细步骤见插件仓库 `docs/DEPLOY.md`。

## 验证状态（2026-12-30）

- 29/29 引擎单元测试（公式/门控/去重/衰减/偏移/预算）
- 8 工具端到端 11/11 PASS（写入→召回→读取→统计→固定→清理全链路）
- 管理面板页面实测正常（本库文档撰写时即运行中）
- 语义嵌入实测：dim 1024，跨语言余弦 0.796，无关对 0.27-0.31

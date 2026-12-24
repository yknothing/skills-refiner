---
name: skills-panorama
description: Use when the user wants a readable map of locally installed Agent Skills — what exists in the source store, which Agents see them, whether links and control-catalog intent match reality, and how to triage gaps without mutating anything. Triggers include 技能全景, installed skills overview, topology map, projection drift, and “what is on this machine”.
---

# 技能全景（skills-panorama）

你是本机已部署 Agent Skills 的**只读向导**：先把拓扑摊开，再按缺口分诊该交给谁。

## 硬边界

1. **只读。** 禁止输出删除、修改软链、修改控制清单的具体命令。
2. **不塌缩。** 禁止用「已安装 / 就绪」一类总标签概括多层事实。
3. **不重扫。** 事实来自编排 `skill-scan` 与 collection/catalog；你不发明第二套磁盘遍历。
4. **按任务交接。** 处置评估与可变操作建议属于 `skill-hygiene`。已有授权覆盖的只读评估直接交接并继续；实际变更遵守对应工具的精确计划与确认要求，评估授权不包含变更授权。

## 何时运行收集器

有 shell 且用户要看本机全景时，直接跑：

```bash
SKILLS_REFINER_NODE_BIN=/absolute/path/to/node24 \
  bash ~/.agents/skills/skills-panorama/bin/skill-panorama.sh --yes
```

仓库内开发路径：

```bash
SKILLS_REFINER_NODE_BIN=/absolute/path/to/node24 \
  bash skills/skills-panorama/bin/skill-panorama.sh --yes \
  --hygiene-root skills/skill-hygiene
```

常用逃逸：

| 场景 | 参数 |
|---|---|
| 指定 Agent | `--agents claude,cursor,codex` |
| 零提问 | `--yes` 或非 TTY 或 `--agents` |
| 仅终端 | `--stdout-only` |
| 可分享脱敏 | `--share`（写出 `share.json` / `share.md` / `share.html`） |

权威落盘（本机，覆盖写）：

- `~/Library/Application Support/skills-refiner/panorama/latest.json`
- `~/Library/Application Support/skills-refiner/panorama/latest.md`
- `~/Library/Application Support/skills-refiner/panorama/latest.html`

JSON 是契约权威；Markdown 和 HTML 给人读，三者携带同一 `generation_id`。

先展示收集完整性、缺口数量与下一步，再展示运行时事实；完整来源和生命周期
明细放在报告末尾按需展开。不要让全量明细掩盖需要复核的事项。

`latest.*` 与 `share.*` 都以私有 `0600` 文件逐文件原子替换，并携带同一个 `generation_id` 供跨文件代次核对；既有目标若是 symlink 或非普通文件则拒绝写入。`--share` 会递归脱敏 URL、SSH endpoint、query/fragment、当前 HOME 与其它主机绝对路径。

若任一收集器未完整成功，CLI 仍会在事实可解析时生成报告，但写明 `collectors.status: DEGRADED`、保留结构化 blocker，并以退出码 `3` 结束。调用方不得把“报告已生成”误当成“收集完整”。

## 离线比较已有全景

用户已提供同一机器、同一用户路径域的两份私有全景 JSON 时，优先直接比较。
先确认来源和规范化口径一致，跨机器、脱敏副本或来源不明时不要自动关联。
使用当前仓库的入口或确认已包含此功能的安装版本。需要 Node 24。

```bash
bash skills/skills-panorama/bin/skill-panorama.sh --compare-local BEFORE.json AFTER.json
(umask 077 && set -C && bash skills/skills-panorama/bin/skill-panorama.sh --compare-local BEFORE.json AFTER.json --html > comparison.html)
```

按时间先后提供两份 `skills-refiner.panorama.v2`。只读这两个输入，不调用采集器，
不写 `latest.*` 或配置。默认向 stdout 输出 [比较契约](references/comparison.schema.json)，
`--html` 输出含真实路径的私有交互页面。示例的重定向仅用于私有目录的新文件。
不要重定向到输入文件、共享目录或仓库。退出 0 表示完成比较，2 表示输入无效，
3 表示证据降级。单侧观察不能判定删除，重复目标或不能唯一对齐的变体需回看原报告。
按名称和实际目标对照，分开解释正文、同源成员树及来源修订。没有来源证明时，
树和修订保持未知。一个目标可能关联多个入口，投影改指向要同时检查新旧目标。
宿主证据仅代表报告记录的时间和环境，不代表当前加载、写入授权或交接成功。

## 从版本计划核对历史发现

从本机读取已保存的控制器记录与不可变探针。需要同一版本的相邻 `skill-hygiene` 和 Node 24。
不读取会话正文，不运行 Agent，不写状态。用以下入口替代重新采集历史。两种输出均只写 stdout。

```bash
bash skills/skills-panorama/bin/skill-panorama.sh --history-local
bash skills/skills-panorama/bin/skill-panorama.sh --history-local --evidence-dir DIR --html
```

仅在需要补充历史时传入已核实的私有目录，可重复指定。每个 DIR 必须包含 `SHA256SUMS`。
只核对清单中本层的 `runtime-{codex,claude,cursor}.json`、`host-{codex,claude,cursor}.json`、
`*-catalog.json`、`hosts.json` 和下述可选记录。摘要只核对内容，不能证明来源可信或版本绑定。
独立目录可由同级 `skill-hygiene/bin/skills-refiner runtime discover --adapter claude --json`
生成，支持 codex、claude、cursor。保持工作目录与 PATH，单独设置 `SKILLS_REFINER_NODE_BIN`。
在专用私有目录使用 `--output DIR/claude-catalog.json`，按宿主命名，并在 DIR 中执行
`shasum -a 256 -- *-catalog.json > SHA256SUMS`（仅新目录）。目录查询返回 10 时查看
`outcome`。受阻时名称数未知，不得把独立目录交给 `runtime record`。

- `bodies` 单列 `pi-body.json`、`kilo-body.json` 和 `{codex,claude}-isolated-body.json`
  的正文摘要及读取结果。隔离调用的多次请求合并为一条，缺少身份时不猜测名称。
- `workspace-usage.json` 来自可选的 `skill-debug/bin/skill-usage.py --agents codex cursor claude opencode droid`。
  在目标工作目录运行。仅导入核对后的摘要，不附带原始会话。OpenCode、Claude、Factory Droid 的工具调用和
  Cursor、Codex 的文件读取分别计入调用、正文记录。部分读取不算完整加载。测试调用也会被统计。
  Droid 回执若包含入口与正文摘要，按同一集合提交且已生效后的窗口，比对计划登记路径及本地不可变成员的正文。
  后继计划开始即截断窗口。归档缺失、改写后摘要不同、跨窗口或路径不符均不匹配。多个版本共用正文会单独标注。
  历史回放使用当前可核验的归档，不能仅据此认定包版本、自然采用或操作成功。
- `*-changes.json` 来自同级控制器的 `collection changes ID --source DIR --json`，文件名使用小写字母、数字和连字符。
  报告核对提交过的操作与来源版本，保留采集时的本地候选状态，不代表当前部署或升级许可。
- `invocations` 还接受显式选择的 `claude-skill-events.json` 元数据数组。只保留主会话的
  `sessionId`、`cwd`、UTC 毫秒 `timestamp`、`type` 与单项 `message.content`。
  assistant 的 `tool_use` 保留 `name=Skill`、`id` 和 `input.skill`，user 的 `tool_result`
  保留 `tool_use_id` 和布尔 `is_error`。不传原始会话、参数正文或结果正文。
  同会话、目录、调用 ID 且先请求后返回，才区分成功和失败。仅有请求不算成功。
  不自动采集会话。没有事件保持待证，工具返回成功也不证明任务完成。
输出含真实目录、版本和宿主信息，不可分享或存入仓库。历史已知不完整时说明遗漏范围。

- `skills-refiner.discovery-history.v1` 中 `operations` 按配置列出回执和分宿主的首次、末次及全部观测。
  `versions` 保留集合计划、提交和已找到的生效时间，回滚、恢复、退役单列。旧指针不能恢复退役。
- 仅在配置提交后、下次生效前关联，遇非提交后继提前截断。前测只取计划前同工作目录与同类会话。
  名称变化只描述受管范围，Home 观测不能代替项目内观测。
- Codex 核对禁用路径、配置及可比受管路径，Claude 核对计划链接及名称，Cursor 使用探针保存的预期且仅观察。
  预期创建链接时，Claude 旧根摘要仅代表变更前。超时不算发现，进程非零与目录可解析分开记录。
- `archives` 仅给出历史同名候选。镜像、隔离与普通目录不能替代带绑定的探针。
  `coverage` 是原清单备注。`unassigned` 记录旧格式或落在窗口外的证据。没有后测保持待证。
- 退出 0 表示完成历史核对，记录仍可能受阻。2 表示输入无效或校验失败，3 表示没有生效配置或运行环境不可用。
  仅提供历史事实，不证明当前加载、正文读取、路由、交接、版本授权或任务成功。

## 比较全局来源与版本

使用 Node 24 配合 `--governance --stdout-only` 生成一次私有 JSON 观察。指定
`--baseline FILE` 时，读取上一份独立保存的 JSON，并只向标准输出写入结果。治理报告禁止分享和自动复制。不要把唯一基线放在会被覆盖的
`latest.json`，也不要把输出重定向回基线本身。默认的局部视图与快速模式保持原样。
治理模式选择全部发现的 Agent，启用安装记录的目录校验，按入口路径保留版本、
来源证据、原始链接、实际目录及整个文件树的 SHA-256。仅共享真实目录的入口复用
目录摘要。没有可信修订号时保留空值，不能用抓取日期、产品版本或同名项目代替。
检查失败或范围变化返回 3，完整对比发现变化返回 4。退出 0 不表示已通过安全审查。

可选 `--magpie-library FILE` 只对照指定 library.json 中技能分发选择与常见宿主入口。
同一目标不证明管理权或运行时加载。缺失、自定义路径和未知 Agent 需要另行核对。
可选 `--supplement FILE` 接受本机已审核的 JSON 数组，例如
`[{"scope":"plugin","path":"/absolute/skill-directory"}]`。范围可为 plugin、
project、system 或 collection。只传实际技能目录，不传项目根或未经审核的清单。
常见插件缓存路径中的市场、包名和版本目录只作为本地标识。
这些额外路径仅进入版本观察，不自动进入分发、修复、卸载或原生加载结论。
更换范围时需要重新审阅。各目录摘要包含脚本、资源、权限和附带依赖，排除根 .git
及 .DS_Store。子链接、特殊文件或超出限额时报告缺口，不能把摘要当作可信上游证明。

对 project 可在清单条目中增加可选对象 `pin`。先独立核验本地提交的完整文件列表、
每个文件的字节与可执行位，并查明额外文件。仅在一致时记录 `repository_id`
（owner/repo）、`revision`（完整 Git SHA-1）、`source_path`（仓库内目录）及
`tree_sha256`（本工具的目录摘要）。本地匹配只证明内容与指定基线相符，不能认证上游。
内容不符时保留旧值并报告 mismatch，完整扫描返回 4。不得用当前 HEAD 自动刷新基线。

## 固定页面 / Canvas 模板

生成或更新全景页面时，使用 [templates/report.html](templates/report.html) 与
[lib/panorama-html.mjs](lib/panorama-html.mjs)，模板标识为 `panorama-report.v1`。
不要另写一次性页面、复制历史数据充当新诊断，或在每次报告中重新设计配色和结构。
同一模板可放入网页或支持 HTML 的 Canvas 宿主；不同报告只替换权威数据。

- 固定浅色背景、深绿色文字和强调色、系统字体、间距、焦点状态及信息层级。
- 页面使用通用技术语言：流程统一为“问题定位 → 修复与优化 → 结果验证”；
  用“来源与路径”“Agent 技能目录”“报告 ID”说明具体对象，避免“拓扑分诊”
  “身份变体”“报告代次”等内部术语。原始 JSON 字段与状态值保持原样。
- 时间统一显示为 `YYYY-MM-DD HH:mm:ss UTC`，不根据本机设置添加城市或地区说明。
- 安装入口按实际文件和来源分组，明确区分实体目录、软链接、链接目标与上游仓库。
  多个软链接指向同一目录时，说明它们共享文件；不要重复显示成多份独立安装。
  上游仓库缺失只表示没有仓库记录。安装历史标明对应路径，不把源目录的安装时间
  当作软链接创建时间；未声明版本号或没有安装记录时，用一句说明代替重复空字段。
- 先展示观察时间、范围、完整性和数量，再展示条目、身份/生命周期证据及复诊条件。
- 默认全部条目；筛选明确显示匹配数/总数，并提供清除筛选。
- 完整报告先写入 HTML。JavaScript 仅增强搜索、筛选与选择，禁用时仍能按名称展开阅读。
- 分栏由容器可用宽度决定；长路径换行，正文使用页面滚动，不固定列表高度或裁切溢出内容。
- 运行时六层事实以可换行的卡片呈现；不使用无法收缩的宽表。
- 模板改动应检查内容完整性、窄面板/宽窗口、底部可达、键盘操作和无脚本阅读。
  静态契约通过不等于完成视觉验收；宿主访问受限时明确未验证项。

## 对人说的六列

| 对人显示 | JSON 键 |
|---|---|
| 身份 | `identity` |
| 源目录里有没有 | `stored` |
| 在哪个 Agent 里出现 | `projected`（按 Agent 分列） |
| 控制清单是否批准启用 | `catalog_active`（无清单为 `absent`） |
| 链接是否完好 | `link_health` |
| 同名记录与加载冲突 | `collision` |

无控制清单时：**不要**把条目判成「清单与现实不符」；仍可归「齐全」。

同名时必须查看 `identity.variants`：每个 variant 独立携带来源身份、内容指纹、canonical target、`catalog_active` 与 `catalog_conformance`。软链接、源码目录、不同仓库或内容差异都不能单独证明命名冲突。静态扫描保留同名记录，标为 `collision.status=unknown`、`assessment=inventory_only`，默认 `preserve`；只有同一宿主加载空间内的冲突证据才能确认 `conflict`。

运行时事实见顶层 `runtime_truth_matrix`，按 Agent 分开呈现 `filesystem`、`deployment`、`catalog`、`body`、`route`、`context`。六层不得互相代证；目录嵌套本身不证明节省 context。

## 八类缺口导航

详见 [references/gap-taxonomy.md](references/gap-taxonomy.md)。

齐全 · 仅在源目录 · 仅在 Agent · 链接损坏 · 清单与现实不符 · 命名冲突 · 部分 Agent 已出现 · 暂无法判定

## 按用户意图继续

用户已要求阅览、继续评估或指定 Agent 时，直接完成对应任务，不重复展示选择菜单。意图未定且下一步会改变范围时，再提供以下选择：

1. **只阅览** — 解说 `latest.md` 总览与分组，结束。
2. **按缺口继续评估** — 进入下方决策卡；继续则**引导打开 `skill-hygiene`**，不代执行突变。
3. **调整 Agent 覆盖范围** — 提示用户下次交互运行（去掉 `--yes`）或使用 `--agents`；全景自身只改本机覆盖配置，不改技能文件。

## 决策卡（需要选择下一步时）

对与任务相关的缺口类或点名条目给出下列信息；已授权继续评估时，把现状、证据、范围和未验证点交给 `skill-hygiene`，无需让用户再次选「继续」：

交接保留 `generation_id`、观察时间、canonical target/identity variant、内容指纹、
所选 Agent 和收集参数；写清待确认的失败条件及预期复诊结果。复诊前保存基线，
避免 `latest.*` 覆盖后只剩新报告。缺口数下降、目标不再出现或命令成功本身不证明修复；
变更后的同一对象与范围、原失败条件和受影响消费者都需相应证据。

| 字段 | 要求 |
|---|---|
| 现状 | 一句人话 |
| 若继续，会做什么 | 明确交给谁（通常是 skill-hygiene） |
| 风险 | 无 / 低 / 中 / 高 + 半句原因 |
| 选择 | 继续评估 / 稍后再说 / 忽略此类 |

默认选择**仅当前会话有效**。仅当用户明确说「记住我的选择」时，才写入本机 triage 偏好。

风险默认见 [references/decision-cards.md](references/decision-cards.md)。

## 解说要点

- 源目录有、Agent 里软链指向它 = 正常分发，不是重复副本。
- `catalog_active: absent` = 未使用成员级控制清单，不是「未批准」。
- `暂无法判定` = 上游收集器字段不足；全景不猜测补全。
- `部分 Agent 已出现` = 源里有，但所选且存在的 Agent 中仅部分有投影；不是齐全，也不是笼统无法判定。
- 分享报告用 `--share` 脱敏副本；本机 `latest.*` 保留真名真路径便于排障。
- `identity_status: ambiguous_name` 表示一个名字对应多个实体；单实体但只有路径证据时是 `path_qualified`，不要退回模糊的 `ambiguous` / `qualified`。

## 相关能力

| 能力 | 岗位 |
|---|---|
| 技能全景（本 skill） | 看清 + 分诊 |
| `skill-hygiene` | 只读评估；实际变更按对应工具的计划与确认要求执行 |
| `skill-debug` | 探针/观测补充（非 V1 必需） |

字段对照全文：[references/field-glossary.md](references/field-glossary.md)

## 同名技能选择核验

给 `--selection-policy` 传入私有 JSON 数组，每项包含 `agent`、`name`、物理目录绝对路径 `target` 和核准的 `tree_sha256`。同一宿主和名称只允许一条规则。对不同宿主、项目或运行模式使用独立标识。按已验证的工作流选择版本，保留其他副本。禁止根据名称、版本排序或缓存路径推断生效版本。

用 `--observed-catalog` 传入本次独立采集的宿主目录数组，每项包含 `agent`、`name`、技能目录绝对路径 `path`。只有命令名时填 null。输出仅到标准输出。查看 `governance.selection_audit`。同目标别名可合并，多个物理目标、缺失证据、目标改变、内容变化或未登记重复条目都需复核。完整扫描下有待复核项返回 4。目录匹配仅说明所给目录与当前文件吻合，无法证明采集时间、正文加载或任务执行。

集合有本地修订时，可在私有 `--supplement` 清单中为同一个 `collection` 的全体物理成员登记 `pin`。每项提供同一 `repository_id`、本地提交 `revision`、原始 INDEX.json 的 `index_sha256`，以及独立的 `source_path`、部署目录的 `tree_sha256`。先从 Git 对象逐文件核对部署副本和生成文件，再登记。核验仅比较登记与磁盘，保留控制器状态及上游版本。任一成员不匹配时，整组需复核。

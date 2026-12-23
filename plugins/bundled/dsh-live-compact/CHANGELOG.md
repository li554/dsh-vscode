# 版本变更

## 1.2.2 (2026-12-23)

- 新增默认关闭的「首轮前缀优化」。开启后，空白新会话和独立子代理会先保存已获准的工作区指令与完整技能目录，再保存任务。继承历史的分叉、指令增量或来源不完整时保留原顺序；高级设置留空仍沿用环境变量或默认值。
- 阶段折叠提示、工具参数和执行检查统一为每次 1–8 项。工作组（`r*`）和摘要组（`x*`）分别按上下文中的顺序选择连续区间；跳过中间组时会指出具体缺失组，例如 `Invalid non-contiguous fold boundary: summary skips x3 after x9`。
- 先执行 `find`，或折叠在写入前被拒绝时，原有会话和授权范围仍有效便可在下一步重试一次；重试不会扩大范围，也不会反复续期。
- 归档写入前同时核算正文和元数据的占用，容量不足时先拒绝写入。淘汰归档时成对处理正文和元数据，并继续保护多层折叠引用的原文。多项折叠在追加会话事件前失败时，会清理本次已写入的归档。
- 兼容 Responses 路由的复合工具调用 ID，归档、回读和后续折叠保留完整原文指针。修复 Windows 首次回读时，权限收紧可能导致校验误拒的问题。
- 文件引用识别支持中文、带空格的路径和 `filePath` 字段，避免把归档自身的路径当作用户文件。
- 小切卡片按实际事件范围记录后台任务，避免同一轮多次小切时混入区间外已结束的任务。

感谢 @Carvyo、@aonooes、@as55-s 和 @ggfgfgf-on 的贡献。本版整合 #107、#112、#113、#119、#120、#121、#122、#123。

## 1.2.1 (2026-12-22)

- 修复 Web 和桌面端热更新后，已挂载的 PTC 等隔离预设仍使用旧引擎，导致 `live_compact_context` 找不到当前会话的问题。
- PTC 模式下，阶段折叠提示会给出 `run_code` 调用示例。`fold` 和 `replace` 必须单独执行，同一次 `run_code` 中不能混用其他工具。折叠保留外层调用及其结果，便于重新打开会话。
- 修复未配置时设置面板误显示 `false` 或 `undefined` 的问题。本地小切、大结果入站归档、阶段折叠和折叠保守度留空时沿用环境变量或默认值。
- 检测到 `dsh-compaction-weave` 时主动让位，避免两个压缩插件同时接管。
- 安装说明优先介绍桌面端和 Web 网页端的应用内添加方式。

## 1.2.0（2026-12-22）

- [四模型前后端 416 场全矩阵实测报告](docs/benchmark-dsh-1.2.0.md) · [结构化数据](docs/benchmark-dsh-1.2.0.json)。默认三层融合对比 Billion Context，整题全过 85/104 对 71/104（+13.5 个百分点），检查通过 2,636/2,668（+46 项），加权缓存命中率提升 6.8 个百分点，未缓存输入减少 47.5%。后端 24/24 全过，仅 1 次原生大压缩，未缓存输入减少 58.3%。

- 常用设置新增 `localCut`，默认开启三层融合。使用 `localCut: false` 或 `SPINE_LOCAL_CUT=0` 进入原生 Penro Loop 模式，停用轮中、轮末小切和小切后台捕获，保留动态归档、阶段折叠和官方大压缩。经典模式保留小切并关闭 `ingressOffload` 和 `stageFold`，两者也支持 `SPINE_INGRESS_OFFLOAD` 和 `SPINE_STAGE_FOLD`。

- 使用 Penro 动态入口门槛和折叠决策，按实际模型用量学习摘要成本。区分本地小切、模型折叠与官方摘要，保留完整的已完成步骤和回读反馈。

- 修复 #104。DSH 0.3 本地小切和阶段折叠遵循原生 prune/replace 协议，增加旧日志修复命令 `dsh-live-compact repair-v4`。
- 新增入站结构化预览、按会话隔离的 Shadow 回读、临时阶段提示、多层折叠目录和轻量模型保护。保留 1.1.23 本地小切与官方压力摘要路径。
- 感谢 Xiangjin Xie（向近，[@muzhi-xie](https://github.com/muzhi-xie)）的 [muzhi-xie/penro-loop](https://github.com/muzhi-xie/penro-loop)（Apache-2.0，[arXiv:2612.27532](https://arxiv.org/abs/2612.27532)）。移植的策略代码和授权说明见 NOTICE、LICENSE-PENRO。

## 1.1.23（2026-12-20）

- [三模型同题对照](docs/benchmark-dsh-1.1.23.md) 满分 46/60，评分点 1,156/1,173，加权命中 94.519%。较 1.1.22 少 1 道满分题、多过 1 项，三路合计多用 3,444.4 秒。

- [#102](https://github.com/Tranquillitatis-Lab/dsh-live-compact/issues/102) 修复 DSH 0.3 先挂载预设时，`takeoverPresets` 静默失效的问题。插件启动后会检查已挂载的隔离压缩组，按预设 ID 接管启用中的原版引擎，让同组的 `/compact` 绑定新服务。接管只影响运行时，不改写预设文件。
- [#97](https://github.com/Tranquillitatis-Lab/dsh-live-compact/pull/97) 支持按插件列表识别自定义 Agent 预设及其插入行，白名单可指定自定义预设 ID（感谢 [@SxyLao1](https://github.com/SxyLao1) 贡献）。

- [#101](https://github.com/Tranquillitatis-Lab/dsh-live-compact/issues/101) 压力压缩跳过仅含一个官方检查点的区间。切换模型时若无法继续压到软阈值以下，按目标窗口扣除预留输出后的消息预算复核。达到或超过预算时，若可安全合入更多尾部内容，最多再压缩一次。最终用量须严格低于预算，摘要请求失败、配置错误或取消仍会中止切换。
- 未找到可切区间的记录补充触发阶段及轮中步骤号。
- [#100](https://github.com/Tranquillitatis-Lab/dsh-live-compact/issues/100) 同一路由的官方压力摘要连续失败 3 次时告警一次，记录连续失败次数和最早可再试时间，按实际摘要路由保留 30 秒间隔，修复切换对话模型时对同一专用摘要端点的提前重试。轮末小切提交日志补上 `trigger=turn-end`，仅轮中提交带 `stepEndSeq`。
- 轮中小切避免只移除清空或完成记录而让更早的未完成待办重新出现。为保留待办而缩小切段时，上下文低于 64,000 token 且净减量减去预估重写量不足一张卡片的大小，就推迟小切。提交前按实际卡片大小再检查一次，原有重写上限不变。
- 轮中小切保留最近一次成功写入且尚未完成的待办清单，以及同批工具的调用和返回。只在原切段内尝试缩小范围，空间不足时保留原文。轮末策略不变。
- [#98](https://github.com/Tranquillitatis-Lab/dsh-live-compact/issues/98)。兼容 DSH 0.3 摘要所需的会话状态。切换模型时沿用新模型，保留显式设置的专用摘要路由。启用 forceCurrentModel 后优先使用当前选择。0.3 上定向摘要请求超过目标窗口或无法核实容量时中止，不自动回退到原模型。
- 0.3 本地小切使用裁剪事件和相邻替换，避免触发官方摘要的系统提示重建。官方摘要与 0.2 原有事件协议保持不变。新增的系统消息和之前的前缀均受保护。
- 切换模型的首步直接进入压力压缩时也检查工具原文备份。缺失备份时跳过工具裁剪。
- 保留 0.2 支持。0.3 的宿主组件回归覆盖 0.3.0-rc.2、rc.3 和 rc.4，正式版 0.3.0 只验证版本判断。未声明整个 0.3.x 兼容。

## 1.1.22（2026-12-17）

- #91 后续。减少中文研究描述、技术名词和带 Markdown 强调的句子触发「未保留决策」的情况。同一句里的实际选择、改用、待确认问题仍需保留。没有扩大助手正文进入卡片的范围。
- #19 后续。非空卡片的成本估算无效时保留原文，防止绕过收益检查。逐刀日志增加触发阶段，轮中另记步骤结束事件序号。轮中限频、重写预算及轮末连切计费规则不变。
- #80 后续。备份目录短暂变化而中止读取时，全量和分批恢复下次都能重新核验。继续检查目录身份、原文和元数据，普通写入失败仍走原有重试路径。
- #89 后续。可选上下文快照的额外估算报错或无效时，保留通过检查的原卡片。快照仍默认关闭。
- 轮中卡片只为已核对配对关系的文件读写和编辑保留安全的短相对路径，避免重复工具调用 ID 造成错配。
- [三模型同题对照](docs/benchmark-dsh-1.1.22.md)中，加权缓存命中率提高 1.535 个百分点，未缓存输入减少 23.32%，耗时缩短 26.06%。整题满分从 48 降至 47，GLM‑5.3 Flash 从 16/20 降至 14/20。

## 1.1.21（2026-12-15）

- 修复切换模型时官方大压缩仍请求上一个模型的问题。手动和自动压缩识别会话中待生效的模型，切换前检查使用宿主传入的新路由。默认尊重专用摘要模型，新增高级选项 `forceCurrentModel` 可强制跟随当前模型。跨供应商切换时，历史内容会发送到所选供应商。
- #93 修复压缩引擎交接时，依赖旧服务的命令可能导致启动或热加载一直等待的问题。由 Cordis 释放旧绑定，保留进行中命令的清理顺序和禁用后的原版恢复。补上 Cordis 4.0 在接管失败后异步清理时，原生服务和 /compact 命令可能再次消失的回退处理。Windows Desktop 原现场尚待复测。
- #91 后续。缩小中文说明句中“正选择”“多样选择”“选择偏差”和因果描述的误拒范围，仍逐处检查未保留的真实决策。报告者的三句脱敏样本待复测。
- 增加离线缓存观测和策略对照工具。轮中小切继续默认开启，线上切点、预算、缓存前缀保护及导出接口保持不变。

## 1.1.20（2026-12-15）

- 默认开启轮中小切。启动前设 `SPINE_MID_TURN=0` 可恢复仅在轮末小切。同一轮长任务达到 48,000 token 后，可在完整工具步骤和下次模型请求之间小切一刀。保留最近工具轮（含长读取）、官方压缩优先、备份失败拒切和原轮末维护。轮中提交单独记录触发步骤。
- 限制长工具链反复重写缓存。轮中选段至少间隔 4 步，成功后需再增长 8,000 token。预计净缩短至少 8,000 token 且能覆盖预计重写量时才提交。同一轮最近 48 步最多切 6 次，累计预计重写不超过 96,000 token。
- 降低短前缀和连续小切带来的重写。上下文低于 64,000 token 时保护缓存前缀，低于 80,000 token 时提高近期重复切的净省要求。选段后和提交前各复核一次，保留原有轮末维护与高压力保护。
- 轮中卡片合并已配对的工具证据和原文序号，避免重复列出命令。常见文件操作附带简短的相对路径，便于区分同一批读写。轮末格式、备份和恢复规则保持原样。
- #91 修复部分 POSIX 文件系统在修改权限后把同一 shadow 目录或文件误判为已替换的问题。权限已合规时跳过重复修改，需要调整时通过打开的文件描述符修改并复核身份和权限。保留 Windows ACL 与恢复校验。
- #91 减少科研正文中“正选择”“多样选择”触发的卡片误拒。同一句中另有明确决策时继续保护该决策。

## 1.1.19

聚焦解决长会话多失败工具与超大单轮排空中的三项压缩质量瓶颈，提升单刀有效净省量、降低重算 `rewrite` 并消除尾地板自锁。

- **卡片引导的平衡右边界二分回缩（`index.js`）**：
  - `evaluateCandidate()` 在 `[picked.start..candidateEnd]` 因跨过多个超 `TOOL_BUDGET`（2,400 字符）报错工具或未决决策句被 `buildCard` 拒切时，不再直接放弃整段 `32K` 普通候选退回早期小 `read` 轮次或尾端 `longPicked`，而是基于记忆化二分搜索在平衡 `allStarts` 右边界集合内回缩定位阻塞点前的最宽合法段，并重新核验真实用户硬边界、`trimmedGain >= chunkMin`、`trimmedTokens <= chunkMax`、`card.ok === true` 与净收缩守门（最宽 `ok` 段若未满足尺寸守门则继续窄化搜索；区分 `card-rejected` 与 `card-not-smaller`，并保留单候选未回缩 `card-not-smaller` 的既有 fail-closed 告警语义）。
  - 左向扩展平衡回退前新增 `furthestExpanded` 守卫；`evaluateHistorical()` 延迟 `freshShadowFile`（`attachShadow: false`），仅在胜出返回时通过 `attachChunkShadow()` 分配 shadow 文件名。
- **单轮 `>64K` 多趟 `drain` 最老窗口前向打包与尾地板防自锁（`index.js`）**：
  - 新增 `resolveOrdinaryWindow()`（`MAX_ORDINARY_STEPS = 48`、`MAX_ORDINARY_WINDOWS = 8`）：按扣除卡片框架后的真实净省量 `netSavedOf`（`spanTokens - framedTokens`）左移搜集多趟平衡窗口，在当前活跃用户阶段已获得合法切段（`planned.length === 1`）后锁定 `minSearchStart` 不回跨 `lastUser` 破坏早期缓存前缀；通过 `trimOldestWindowToDeficit()` 裁剪最老窗口并通过 `packOldestWindowForward()` 向右打满至 `chunkMax`，使 Pass 1 优先在较老历史提交完整低水位切片，不再在最新尾端种下 `floorCard` 反锁早期历史。
  - `selectOrdinary()` 调整 `longPicked` 抢占条件为 `longSaved > ordinaryEntry.saved && (longEndIndex <= ordinaryEntry.endIndex || longFinishesDrain)`，防止未完成排空的尾端 `longPicked` 提前封死更早的普通可切历史；`finishTurn()` 向 `selectNewestChunk()` 传入 `estimateMessage`。
- **中文技术复合名词误判收紧（`plan.js`）**：
  - `unresolvedAssistantDecision()` 将裸 `选择` 收紧为 `选择(?!器|框(?!架)|项(?!目)|菜单|列表|符(?!合))`，豁免 `选择器`（如 CSS 选择器）、`选择框`、`选择项`、`选择菜单`、`选择列表`、`选择符`，同时继续拦截 `选择项目`、`选择框架`、`选择符合` 及动词 `选择`。
- **验证与三模型 60 题实测（评估冻结提交 `84f257f`）**：
  - 独立只读代码复核 `PASS`（首轮 `0 P0 / 1 P1 / 5 P2` 全部修复并补 `test/candidate-1.1.19.mjs` 9 项回归，二轮复核 `0 P0 / 0 P1 / 0 P2`）。
  - 全量 `npm run test:gate`（DSH `0.2.0-rc.2` / Cordis `4.0.5`）与 `npm run test:compat41`（DSH `0.2.2-rc.1` / Cordis `4.1.0`）均 **7/7** 独立门禁 + `turn-end-bridge` **28/28** + 主套件 **776/776** 零失败通过；历史 `120` 会话轮末回放 `0` 失败、省量 `+98.8%`、`rewrite -16.6%`、`card-rejected` 由 `21` 降至 `0`。
  - **三模型 60 题 / 1,173 项实测通过**（DSH `0.2.0-rc.2` 串行同口径）：**`60/60 clean`**、`0` 次 `terminalOutputCaps`、**`60/60` 次 `spine-maintenance.jsonl` `completed` 零异常**、**`0` 次 `card-rejected` / `0` 次 `unbalanced-tool-pair`**；累计 **`68` 刀省下 `1,127,643` token（均 `16,583` tok/刀，较 `1.1.17` +128.9%、较 `1.1.14` 3.50×）**，`rewrite` `628,160`（`saved/rewrite = 1.80×`），步数加权平均上下文创历史新低 **`38,782`（较原版 −5.1%）**，总输出 **`1,414,375`（较原版 −2.4%）**，加权缓存 **`93.22%`（较 `1.1.17` +0.78 pp）**，整题 **`48/60`**、平均奖励 **`0.97183`（高于原版 `0.97148`）**。其中 **HY4 Flash** 达 **`18/20` 整题、`387/391` Rubric（98.98%）、`0.98824` 均奖与 `75,110` 峰值（−15.5%）四项历史最优**；**STEP-5** 达 **`16/20` 整题、`376/391` Rubric（超原版）、省 `487,424` tok（+87.7%）与 `436,974` 总输出历史最低**；**GLM-5.3 Flash** 达 **`14/20` 整题、`95.55%` 缓存（`1.1.16` 以来最高）、峰值压回 `89,758`（较原版 −21.6%、较 `1.1.18` −24.8%）并省下 `366,672` tok（`1.1.18` 的 3.46×，`rewrite` −46.5%）**。详见 [docs/benchmark-dsh-1.1.19.md](docs/benchmark-dsh-1.1.19.md)。

## 1.1.18

面向 **#91**（长阶段 `chunkMax` 截断落进工具对中间导致小切永久停摆）的根因修复，同步纳入 **#85**（Electron 解包布局与独立运行时锚点解析）及 **#89**（默认关闭的切后静态用量快照环境变量 `SPINE_CARD_USAGE=1`）。

- **#91 工具配对边界收缩与关联选段修复（`plan.js` / `index.js`）**：
  - `selectCutIndexes()` 的 `local`、cloud 最新 `phase`、cloud 跨用户 `extended` 三个分支统一通过 `selectBalancedSpan()` 先将右端左对齐到 `balancedAfter !== false`，再将左端右缩到 `balancedBefore !== false` 后重算 `tokens` 与 `gain`（跨用户分支收缩后跳过落在前端的较早 `user` 边界，并阻止 `end` 停留在较早 `user` / `untrustedNotice` 上），不再因 `chunkMax` 截断点落在工具对中间而整刀作废。
  - 处理单个不可拆多节点 `tool-call` / `tool/result` 工具组联合超过 `chunkMax`（但单节点均未超 `pointerMax`）、恰好卡在工具对边界上的 `chunkMax` 阻塞，以及单个超 `chunkMax` 非工具节点：在不跨越 checkpoint、对应用户边界，且不跳过可 `pointerOnly` 的超大工具的前提下，左移越过不可拆组继续选择最新合法平衡段。
  - 修复 cloud 最新 `phase` 用未收缩 `gain >= chunkMin` 判定后返回裸 `null`、吞掉同阶段 `pointer` 候选与跨用户 `extended` 回退的问题；`extended` 改传含端点的 `crossUserFloor`（避免 `firstUser` 虚占 `chunkMax` 预算），`local` 与 `extended` 补齐同段 `findOversizedTool()` 兜底；三个 `pointerOnly` 快路径补齐 `balancedAfter !== false` 守卫。
  - 并行 `tool-call` 下的 `pointerOnly` 右边界闭合：`evaluateCandidate()` 遇到并发多工具调用中较早一条 `tool/result` 超 `pointerMax` 时，除左扩 `pairStart` 外同步右扩 `pairEnd` 至 `toolPairingBalancedAfter` 为 `true`（仍严格受 `maxEnd` / `longSpan` / `roundEnd` / `pointerSpanAllowed`、左端平衡及失败工具拒切约束）。
- **#91 决策与维护日志可观测性增强（`plan.js` / `index.js`）**：
  - 通过可选 `diagnostics` 透传 `subReason`（不改变既有返回值与公开导出面），写入 `spine-decisions.jsonl` 的 `cut-skip / no-legal-span` 记录（如 `unbalanced-tool-pair`、`below-chunk-min`、`above-chunk-max`、`newer-checkpoint`、`card-rejected`、`at-checkpoint-floor`、`pointer-tool-error` 等）并追加到 drain 告警日志。
  - `spine-maintenance.jsonl` 准确区分 `cancelled` / `deferred` / `failed`（非 `disposed` 的 `agentSignal` 中止与 30 s 超时不再误记为 `failed`，进入 `runMaintenance` 或提交中触发 `standDown()` 记为 `deferred`），并为非 `completed` 记录补充脱敏后的 `reason`（移除 URL 凭据/查询串、Bearer/token 与 `$HOME` 前缀，限 200 字符；`completed` 保持无 `reason`）。`maintenanceOperationSignal()` 在正常完成后立即移除 abort 监听器；启动阶段读取 `homedir()` 包裹 `try/catch` 避免无 passwd 容器导入报错。
- **#85 Electron 解包布局与独立运行时锚点兼容（`adapter.js`）**：
  - `desktopRuntimeManifest()` 在既有 `app.asar/dsh` 与扁平 `app.asar` 之后，补齐解包目录 `resources/app/dsh` 与扁平 `resources/app` 探测（均要求存在 `dsh-compaction-basic` 清单）。
  - 在非打包 GUI 主进程的 Electron 运行环境（如 `ELECTRON_RUN_AS_NODE=1`、`utilityProcess.fork`）中，优先从 `process.argv[1]` 指向的常规 JS 文件反查 `@deepseek-ai/dsh` 所在独立运行时目录（沿用 `resolveFromDesktop()` 严格 `realpath` 目录边界 containment 校验），避免外置独立运行时与陈旧内置 `app.asar` 发生模块身份分裂。
- **#89 可选切后静态用量快照（默认关闭，`plan.js` / `index.js`）**：
  - 感谢 `@Fuxfantx` 提出方案与边界约定。仅在显式设置 `SPINE_CARD_USAGE=1` 时，于普通小切卡片（`!chunk.pointerOnly`）提交拼装阶段在 `Matched lines:` 紧后插入一行单趟估算快照：`上下文快照（本刀切后估算，非实时）：约 X / Y tokens（Z.Z%）。`（不使用 `Intl.NumberFormat`，避免额外原生内存分配）。
  - 未启用时输出逐字节不变；`session.requestContext()?.contextWindow` 缺失/非法/抛错时静默省略；若插入后触碰 `framedTokens >= chunk.tokens` 或 `drain` 模式 1% `minimumSaved` 守门，静默回退原卡片而不判失败。
- **验证与实测（评估冻结提交 `d27b1ee`）**：
  - 独立只读代码复核 `PASS`（首轮 `0 P0 / 3 P1 / 6 P2` 全部修复并补测试，二轮复核 `0 P0 / 0 P1 / 0 P2`）。
  - 全量 `npm run test:gate`（DSH `0.2.0-rc.2`）：**7/7** 独立门禁 + `turn-end-bridge` **28/28** + 主套件 **767/767** 通过（含 `test/adapter.test.mjs`、`test/issue-89.mjs`、`test/issue-91.mjs`）；Cordis `4.1` 依赖定向回归 **33/33** 通过；已解包核对 `@deepseek-ai/dsh-*@0.2.3-alpha.4` 核心包协议无破坏性变更。
  - **GLM-5.3 Flash 固定 20 题 / 391 项实测通过**（DSH `0.2.0-rc.2` 串行同口径）：**`20/20 clean`**、整题 **`14/20`**、Rubric **`384/391`（98.21%，较原版 +4、较 `1.1.17` +2）**、平均奖励 **`0.98003`**、缓存命中 **`94.91%`（较 `1.1.17` +0.11 pp）**、总步数 **`718`（较原版 −8.5%）**、上下文均值 **`41,638`（较原版 −7.2%）**、`12` 刀切掉 **`105,916` token**、`21/21 completed` 零异常（`0` 次 `unbalanced-tool-pair`）。详见 [docs/benchmark-dsh-1.1.18.md](docs/benchmark-dsh-1.1.18.md)（`STEP-5` 与 `HY4 Flash` 复测待单独评审）。

## 1.1.17

- **#83 / #77 Desktop `app.asar` 扁平打包布局兼容**：`adapter.js` 中的 `desktopRuntimeManifest()` 改为按常规文件存在性探测两个宿主依赖锚点——优先使用官方 `DeepSeek Harness` 的 `app.asar/dsh/package.json`（行为与 `1.1.16` 完全一致）；若不存在，仅在 `app.asar/package.json` 与 `app.asar/node_modules/@deepseek-ai/dsh-compaction-basic/package.json` 同时存在时回退到 `app.asar/package.json`（兼容 **DSH NEXT** `dsh-desktop-next` 等将 `@deepseek-ai/dsh-*` 直接装在 `app.asar/node_modules` 的 Electron 打包布局，`pi-ai` provider catalog 解析自动同步生效）；若两者均不存在则返回 `undefined` 干净回退到 `profile/node_modules`，不再抛出误导性的 `ENOENT, dsh\node_modules not found in app.asar`。
- **说明**：官方桌面端仍为主要实机验证目标；除 `adapter.js` 锚点探测外，压缩引擎与备份恢复运行时与 `1.1.16`（`0b22a73`）逐字节一致，完整三模型 60 题测评数据见 [docs/benchmark-dsh-1.1.16.md](docs/benchmark-dsh-1.1.16.md)。

## 1.1.16

以稳定版 `1.1.14` 运行时为基线，集中修复 **#80**（无 `baseURL` 自有协议 provider 压力排空与恢复加固）和 **#77**（Desktop profile 静默未激活）。

- **#80 无 `baseURL` 路由压力排空与历史闭合轮次收尾**：将紧急 `drain` 与云端/本地引擎分类解耦；达到 `48,000` token 压力线后按默认低水位（`32,000`）或已配置停止线排空，允许在压力下优先选择已闭合且原文完整可恢复的历史工具轮，继续保护当前任务和最近 3 个工具轮；对重复失败的官方压力摘要按实际路由和投影做 `30 s` 退避。
- **#80 并发备份与恢复安全加固**：全链路保护正在恢复或已引用的可见 raw 备份、sidecar 与旧普通 checkpoint，不被同会话或跨 worker 轮换提前误删；支持 linkless 文件系统的逐写 inode 绑定 `.wxi-*` 标记与共享无锁总线回退、单次描述符只读校验（`O_NOFOLLOW` / `O_NONBLOCK` / `nlink === 1`）、逐段无折叠祖先链快照、worker 退出/强杀自动回收以及引擎销毁时的重试定时器清理。
- **#77 Desktop profile 静默未激活修复与 Cordis 4.2 兼容**：Electron Desktop 下从内置 `app.asar/dsh/node_modules` 以宿主 ESM 身份解析 `@deepseek-ai/dsh-*` 与 `schemastery`，并补齐 Desktop `pi-ai` provider catalog 解析（支持 `./providers/*` 通配导出）；引擎模块加载失败时立刻向后端日志输出 `spine: 引擎模块加载失败。`；使用 `entryOf` 安全读取 `Symbol.for("cordis.entry")` 兼容 Cordis 4.2，并在旧版 Cordis 异步卸载原版压缩时保留替换后的服务。
- **验证与实测**：全量 `npm run test:gate` 740/740、真实 worker 池回归 107/107、Cordis 4.1.0 / DSH 0.2.2-rc.1 兼容门禁 740/740、两次真实 DSH CLI loopback 回放、macOS 真实 `DeepSeek Harness.app`（Electron 44.7.0 / DSH 0.2.1-rc.3）Desktop 端到端激活与停用还原均通过；独立只读代码复核 `PASS`（0 P1 / 0 P2）。GLM-5.3 Flash 固定 20 题 / 391 项达到 **16/20** 整题、**387/391** 评分项、**95.53%** 缓存命中、峰值上下文 **84,925**（较 1.1.14 整题 +2、评分项 +3、缓存 +0.37 pp、峰值 -7,928）。

## 1.1.15

- 单独设置 `SPINE_STAND_DOWN=1` 时继续返回宿主官方摘要。与 Billion Context 同时启用时，Billion 负责新压缩，Live Compact 可以只读恢复既有卡片。

- 两个引擎热重载时共享工具结果裁剪保护，最后一个退出时还原宿主原方法。Billion 在官方摘要期间接管时，丢弃已失去所有权的结果。
- Desktop 从内置 DSH 目录读取 ESM provider catalog，支持通配导出。脱敏报告保留已知的标准加载错误码，便于区分缺包和不支持的导出。
- #77 Desktop 的磁盘 profile 缺少宿主包时，从内置 DSH 解析。加载失败在后端启动日志以 `spine: 引擎模块加载失败。` 告警。修复旧 Cordis 清理已退场引擎时误删新引擎服务的问题。
- 输出触顶且已经安排续跑时，保留原始上下文，等续跑结束再执行轮末小切。
- 决策日志独立保留最近 1 MiB 的完整记录，追加时使用统计锁。收尾状态记录小切结果、引擎来源和 catalog 状态。
- 更新 DSH 预发布兼容范围，补 Cordis 4.2 alpha 与 rc.12 兼容门禁；用安全读取处理 loader 的字符串和符号属性。
- 新增只读 `status`、`report --redact`、`search`。记录 catalog 加载错误码并退避，成功重试同轮生效；限制压力配置诊断的写入尝试。
- 增加小切模式、shadow 容量和默认关闭的首刀收益门设置。无合法切段的决策记录子原因。补八类宿主通知的去向测试，并识别宿主标记为不完整的 skill catalog 快照。

## 1.1.14

- #51 在已有 shadow 根记录轮末维护何时开始、延期、结束或取消，以及本次提交的小切数。状态日志保留最近 256 KiB 的完整记录。
- #56 宿主拒绝无效的模型压缩预算时，即使尚未备份工具结果，也会尝试将拒绝原因写进私有决策日志。每个会话只去重已经写入的拒绝。
- #73 在 POSIX 上读回备份权限。目录须为 0700，文件须为 0600。正文和捕获游标写入前核对打开的文件身份及权限，不符时拒绝备份并保留原文。
- #71 用统计锁串行更新逐刀明细。每个 shadow 根最多保留 1 MiB 最新完整记录，累计统计继续保存在 `spine-stats.json`。
- #72 同一备份根可分别恢复多个已确认进程退出的锁。记录按完整锁身份保存，原锁及已有恢复记录保留。进程仍存活或无法确认时继续拒绝备份并记录原因。
- #74 兼容使用根上下文符号的 DSH/Cordis。Live Compact 完成初始化后才移交宿主原版压缩，激活失败会保留原版并记录原因，停用后按原配置恢复。

## 1.1.13

- 已执行工具的任务触及单步输出上限后，宿主队列可继续原任务。若首次续接只有思考输出并再次触顶，插件会最后续接一次，提示模型从小工具调用开始。归档保留每次截断和续接的结束状态。
- #56 在已有 shadow 目录记录宿主压力预算拒绝的具体原因。小切替换后归档写入失败时保留原始错误。
- **#67 Windows 子进程兼容**：固定 ACL 脚本由 PowerShell 5.1 的 `-Command` 接收。路径和 SID 通过子进程环境传递，备份前验读实际 DACL。
- **#68 雷霆正文预算**：按 CJK 权重估算假名、谚文、扩展汉字和兼容汉字，并在完整码点处截断正文。
- **#69 宿主注入边界**：`time-context`、`tool-jobs`、`skill-catalog`、`runtime-context`、`subagent-settled`、`retry`、`goal` 和 `tool-goal` 这八类 DSH `user/message` bookkeeping 事件不再阻断小切回溯；未知来源、缺失来源和真实 `user` 消息仍保持硬边界。
- **#69 续接上下文**：小切归档保留宿主原生快照和技能目录的来源记录，续接由 DSH 重新投影当前说明，卡片只保留任务内容与证据。
- **#62 回归保护**：保留 shadow worker 的 eval/import 启动、`already-pruned` 游标推进和 `captureBlocked` 维护重试路径，并在候选门禁中继续覆盖。

## 1.1.12

- **#62 Worker 启动与游标修复**：用 eval import 引导 shadow worker，保留宿主原生启动参数；`already-pruned` 结果标为不可恢复并推进 capture cursor，后续事件继续捕获。
- **维护活性修复**：pre-step 等待增加 3 秒截止；维护超时只 abort 当前 job 并放行 provider 请求，保留 owner/warming barrier 到旧 job settle，避免晚到 cleanup 清掉新 job；catch-up 跨下一轮或让位时不再永久留下 `warming/pendingMaintenance`。
- **#60 候选回退**：普通候选的 pointer、范围、扩展和失败工具出口都能回试长读候选，长读失败才回普通候选。
- **#50 catalog 加载**：优先用 ESM import 加载 pi-ai provider catalog，结果缓存，CJS 加载仅作兼容回退。
- **preset 选择与桌面 bundle 兼容**：`takeoverPresets` 支持 preset ID 白名单；根域替换只识别官方模块名，不误伤第三方同名条目；late bundle 重新挂载官方引擎时先释放旧 root service。
- **可观测性**：已有 shadow 目录会追加 `spine-decisions.jsonl`，记录 engine、让位/冷却、无合法切段、cut 成功/失败、官方摘要和 pre-step 超时原因。
- **跨会话维护与门禁**：pending capture flush 按当前 session 收敛，避免一个会话的补扫拖住另一个会话；`test:gate` 现在实际执行 `test/turn-end-bridge.mjs` 与 `test/v107.mjs`，并补充跨会话等待回归。
- **状态机与首轮路由加固**：复用中的 catch-up 合并维护请求；blocked/retry 超限先恢复可见 raw；turn-stopping 任务纳入维护 barrier，并跳过同一完成边界的第二次 turn/end；首次 provider catalog 未就绪前不会误判为 local。Windows Worker 空闲缓存延长到 60 秒，统计锁可恢复明确死亡 PID。
- **worker 与决策日志生命周期**：无 pending 写入时解除空闲 shadow worker 的事件循环引用；`spine-decisions.jsonl` 通过 shadow root 事务追加并计入容量快照，避免轮换竞态和快路径漏计。
- **维护 retry fencing**：turn-stopping owner 活跃时，blocked/retry catch-up 和暂时缺失完成边界都只排队到 owner 之后，不清掉 barrier、不覆盖 abort controller，也不启动重叠维护。
- **shadow 目标保护**：stats 锁创建后的写入/fsync 失败会清理本次锁；死 PID 恢复用 recovery lock 二次确认；决策日志拒绝 symlink、hardlink 和非普通文件目标。
- **worker 生命周期**：空闲 worker 解除引用，复用时先重新引用，保证 one-shot 宿主也能完成下一次 shadow 写入。
- **宿主注册与 preset 选择**：异步释放迟到的官方 stock service 时先安全脱离 root/fiber store，再构造 replacement；孤立 compaction group 继承外层 preset ID，数组 allowlist 可按文档生效；retry cleanup 只清理自己安装的 job/controller。
- **回归**：补充已剪游标推进、Worker 启动、维护状态、同轮去重、preset 白名单、长失败诊断、真实 #61 硬事实预算和决策日志测试。

## 1.1.11

- **Windows 桌面版小切修复（#62）**：shadow-save worker 过滤宿主继承的 `--input-type=module`，避免 DSH Tauri 的 `ERR_INPUT_TYPE_NOT_ALLOWED`；`already-pruned` 捕获结果保留 retryable，`captureBlocked` 会安排轮后维护重试并保持生命周期等待屏障。
- **候选回退修复（#60）**：普通候选的卡片校验失败后会回试长读候选，避免一条不可保留的决策行放弃整刀。
- **工具事实预算修复（#61）**：硬事实只放入工具前缀一次，不再在正文重复计入 `TOOL_BUDGET`。
- **回归门禁**：新增 #60/#61/#62 定向测试，并将 turn-end bridge 一并纳入完整 gate；发布前完整 gate 577/577、Cordis 4.1 兼容门禁 22/22 通过。

## 1.1.10

- **billion-context 兼容保持**：保留对方接管官方压缩时的让位边界。
- **真实 CLI 轮末小切修复**：在 DSH `agent/turn-stopping` 的 live-agent 窗口执行维护与 catch-up；CLI agent 随后 dispose 时，已开始的本地小切不再被 `runMaintenance` 吞掉。`turn/end` 继续作为兜底。
- **真实验证**：GLM 5.3 Flash 隔离 DSH session 在 51,827 tokens 时提交一刀，切段 12,162 tokens，实际 saved 10,701 tokens；定向回归 10/10，完整 gate 与 Cordis 兼容门禁随发布重跑。

## 1.1.9

- **billion-context 兼容保持**：保留 1.1.7/1.1.8 的让位边界；检测到 billion-context 接管官方压缩时，Live Compact 不改写对方正在接管的会话。
- **恢复低水位小切**：恢复 1.0.6 的合法尾段扩展规则，切点会在不越过用户边界、checkpoint 或不平衡工具对的前提下向左扩展到 `chunkMax`；长读候选不再无条件抢占更大的普通合法跨度。
- **回归证据**：新增“长读与普通跨度竞争”和“合法尾段扩展”定向回归；当前定向桥接与 v1.0.7 兼容检查 9/9 通过。1.1.8 的 WebUniverse 只验证到单题真实小切，完整模型重测不作为本版发布门槛。

## 1.1.8

- **DSH 轮末兼容**：把原生 `turn/end` 的 `max-tokens` 也视为已收尾边界；即使下一轮已经开始，已发布的上一轮边界仍会进入维护。
- **真实小切恢复**：补上 `turn/end` 到维护闸的桥接、同会话维护任务的 `pre-step` 等待，并在 agent 被 DSH 销毁时忽略 teardown 取消，让已经开始的本地小切完成；用户取消、宿主取消和 30 秒超时仍会中止。
- **planner 边界加固**：云端跨题回退只允许跨完整校验的插件通知；真实 user 或来源不完整的通知保持硬边界，避免恶意/损坏来源被误切入 spine 卡片。
- **回归证据**：完整 gate 573/573、Cordis 4.1 兼容门禁 22/22；GLM 5.3 Flash 单题 post-fix WebUniverse 任务 30/30，真实提交后水位从 80,778 降到 78,675；DS V4.1 Flash post-fix acceptance 三题为 30/30、18/24、22/22。
- #49 的轮末维护冻结路径已覆盖受控 headless 复现；Windows 原现场仍需用户环境复测，不在本条中宣称已完成现场验收。

## 1.1.7

- **billion-context 兼容**：保留 1.1.6 的让位行为；billion-context 接管官方压缩时 Live Compact 不再同时改写会话。
- **P1 稳定性修复**：长 read 失败后真正跳过长读分类并回退到普通选点；同一会话重复 `toolCallId` 按原文哈希区分；raw 已写而 meta 未写时可在重启后重建；收窄轮末决策识别并隔离工具证据；避免 shadow worker 超时后留下活动锁。
- **#49 维护让位修复**：大段 catch-up 期间按会话维护闸让出事件循环，推迟重型补扫，减少跨会话请求在 `step/start` 到 `request/header` 之间等待的风险；原用户现场复测仍需继续。
- **#53 发布兼容**：导出 `dsh-live-compact/package.json`，让宿主 bundle loader 可以读取包元数据。
- **测评**：GLM-5.3 Flash Web-Bench React 20 中，原版与 Live Compact 均完成 20/20，浏览器验收均为 59/59；末步缓存命中约为 98.3% / 98.2%。这组数据用于正确率与缓存对照，不替代真实 TUI/Windows 现场验收。
- #51 轮末决策落盘观测、#48 手动指定切点、#50 pi-ai provider catalog 仍列入后续版本或独立项目，不纳入本版修复承诺。

## 1.1.6

- **billion-context 共存**：检测 `bili-native` / `billion-context` 的实际 LOADING/ACTIVE 状态；对方接管官方压缩时，Live Compact 保留官方引擎并让位，finishTurn、compact、shadow 捕获、pruner、cursor 和 recovery 路径均不再改会话。支持 `SPINE_STAND_DOWN=1` 强制让位，并补充一次性告警和回归测试。
- **P0：隔离组接管与边界修复**：接管直接 `agentPresets.register()` 和 Include 加载的 `compaction` 隔离组，覆盖 Deep PTC 的 compaction 与 toolResultPruner 共存；修复 checkpoint、最新回合和 turn boundary 的误判，不把历史完成回合当成当前未完成回合。
- **P1：原始结果与压缩路径加固**：同一会话重复 `toolCallId` 对应不同原文时闭合失败，原文、元数据、owner 和卡片采用私有临时文件、权限核验、fsync 和原子发布；临时 I/O 错误可重试，永久 ACL/清理错误保持 fail-closed；增加 30 秒 shadow worker 超时、长 read 非法切点回退、准确 `keptTokens` 和 turn baseline 收敛，并保留 Thunder 事实来源与显式决策边界。
- **P1：model-level provider endpoint（#45）**：按精确的 provider + model catalog 地址判断 cloud/local，不改变宿主实际请求路由；provider-level 地址继续作为回退。
- 默认 TUI 行为不变；真实 TUI × Live Compact 联合验收、原用户 Windows 长会话复测和 #27/#34 现场复测仍按开放边界跟进。手动指定切点的 feature request（#48）不纳入本版。

## 1.1.5

- #27：把默认/共享根的容量扫描、轮换删除和 cut/official 发布事务移入按 root 串行的受管 worker，保留完整扫描与原有协调协议；worker 复用并在空闲时回收。补齐失败派发、迟到退出和 worker 重建的生命周期处理。
- #34 / #38：轮后返回不等待整批历史捕获，恢复与补抓分批执行；已有备份先只读校验，切片前只重新授权选中原段所需的 raw。保留 Windows 短暂忙重试和失败闭合，目标未就绪时不切。
- Windows 权限熔断在父线程与受管 worker 间共享，worker 重建不能解除；重新授权时保持首次确认的 raw 字节数和 SHA256，文件变化就拒绝切片，不自动重新认证。
- #35：owner 记录增加 PID；无 shared 围栏且旧进程明确死亡时允许新生命周期重建并完整校准。旧格式、活跃/不明进程及 shared 根继续保守全扫，不保证所有生产写入恢复估算。
- #36：保留轮从最新卡片后的工具轮计算，避免卡片边界与保留轮叠加导致 local 长期不切。
- #37：官方摘要返回空或不可用内容时明确拒绝并警告，保留原段；仍使用宿主摘要接口，不保证与其他压缩接管插件独立共存。
- #29：忽略空白 accountLaunchURL 哨兵，允许 cloud 地址兜底；保持用户消息和未知通知边界。
- #33：完整保留预算内的失败诊断及结构化结果额外字段；诊断截短、二次预算裁剪或多个失败结果放不全时，保留原段。已识别失败结果不再走只留 pointer 分支，指针状态也按退出码等结构信号标记。
- #42：兼容 Cordis 4.1.0 在失败构造后的 compaction 服务释放，保留服务身份校验；listener 断言使用 Context 初始基线，不改变 gate 注册方式。
- 增加 `test:compat41` 隔离门禁，核对完整 DSH 0.2.2-rc.1 / Cordis 4.1.0 依赖组合。该组合的 settings 20/20、完整门禁 551/551；原基线同样 551/551，离线 live-fill 门禁 214/214。
- README 按当前行为整理，历史版本与测评保留在本文件；本文件随 npm 包发布。语义意图索引仍只作下一阶段规划，未加入运行路径。
- 公开 #27/#34 的原用户冷装与同规模回退验证仍需继续跟进。历史 Windows 验收记录不代表这两个现场问题已关闭；受控验收与现场结论分开报告。

## 1.1.4

- 修复 #34：空闲维护的大段 catch-up 改为分批让出事件循环；Windows 阴影文件短暂忙时按 8 次上限和退避自动重试，永久失败保持 fail-closed，不阻塞轮次结束返回。
- 游标和 retryable 结果按会话缓存，避免长历史重复扫描；工具结果、raw/meta 字节与 SHA256 在重启恢复后继续校验。
- 本地门禁 `npm run test:gate` 通过 508/508；Windows 2022 x64 与 Windows 11 ARM 的标准用户长会话验收均通过，含 29 轮、进程重启边界和 15,001 事件/356 个工具结果的双阶段捕获恢复。

## 1.1.3

- 修复 #34：工具结果事件不再同步执行 shadow/ACL 文件操作，改为事件循环后排队并按 toolCallId 去重；维护开始前会等待已排队捕获，`captureNew` 仍负责补抓和重试。
- 这条路径避免在模型收到工具结果前被同步磁盘操作卡住；权限失败仍然只拒绝备份，不让宿主 fatal 退出。
- Windows hosted 验收：Windows 11 ARM、Windows 2022 x64 的 Node 22/24 core，以及三套 DSH 0.2.0/0.2.1 普通用户 runtime 均通过；官方 Desktop 普通用户安装、启用、设置保存和重启读取在 Windows 11 ARM 与 Windows 2022 均通过。
- 同一候选又做了 29 轮持久会话回放：Windows 2022 用时 14 分 05 秒，Windows 11 ARM 用时 17 分 08 秒，含第 21 轮进程重启边界和 58 次工具结果捕获。原报告的 93M/第 29 轮冻结没有在这组受控回放中重现；Node 24 首次双进程 cursor 测试的 299/300 竞态重跑通过，作为后续观察项保留。
- Config、验证/头脑风暴模式和自动主题分类继续后置，不改变 1.1.2 的小切默认参数。

## 1.1.2

- 常用压缩参数可以在 DSH 插件设置里改，保留原有环境变量用法。
- 专用备份目录确认只有一个插件进程使用时，低于用量水线可以跳过全目录扫描；完整校准满 60 秒后，下次轮转会重新扫描。默认目录和共享目录继续按原规则检查、清理。
- 扫描不完整或计量不合法时拒绝本次备份。无法确认其他会话已经退出时，不删除它的正文。
- 失败工具结果保留退出码、错误类型、标准错误和标准输出里的关键原因；过长时保留原因和首尾，不能把失败卡片写成正常完成。`npm run test:gate` 也会检查这条路径。
- 提交小切前重新检查 checkpoint、用户边界和工具配对；等待期间出现的新消息也会重新检查。
- 账号模式没有显式地址、恢复旧官方卡片和精确的过程通知可以组合工作；真实用户消息与未知通知仍保留边界。
- 重启后会核验已有备份和游标，再从最近的工作位置继续。
- Windows 会重新设置备份访问权限，失败时停止写备份并保留原工具输出。

### Windows 备份权限

Windows 双用户实测（Actions run `42367713007`，Windows 11 Enterprise ARM / Server 2022 x64）确认：1.1.1 的 `/inheritance:r /grant:r` 会留下其他主体的显式 ACE，第二个普通用户仍能读取备份。1.1.2 改为完整替换 DACL。1.1.3 候选又通过了 hosted Windows core/runtime、官方 Desktop 普通用户安装与设置保存/重启，以及 29 轮持久会话回放；原报告的 93M/第 29 轮冻结未在受控回放中重现，慢存储、超大历史和共享目录压力仍属于后续观察范围。

权限写入改为固定的 `%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`（Windows PowerShell 5.1 / .NET Framework），使用 `-NoProfile -NonInteractive -EncodedCommand`。脚本固定内嵌在已打包的 `shadow.js`，路径、SID、文件类型通过子进程环境传递，不拼进脚本。当前用户 SID 仍由固定 System32 `whoami.exe` 每进程获取一次，脚本再对照自身 Windows 身份。新建受保护的 DACL，只允许当前用户、SYSTEM、Administrators 完全控制；目录 ACE 带 OI/CI，直接修正的文件 ACE 不带继承标志。只修改 DACL，不提权，不改 owner、group 或 SACL，不使用临时宽松 ACL。写后读取实际 DACL，核验保护位、完整 ACE 数量、SID、Allow、权限及继承标志，收到确认才缓存。工具失败、超时、SID 非法或读回不符都会熔断本进程后续备份，不回退到 chmod。

目录缓存核对规范路径、设备/文件编号及创建时间；替换目录或改指向的已知别名会拒绝后续备份。经确认目录内以 `wx` 新建的空文件，核对已打开句柄与路径指向同一文件后，使用继承的 allowlist，不逐文件启动子进程，写入正文前完成检查。既有文件不能只凭父目录缓存获得信任：仅在本进程已确认同一文件身份时复用缓存，否则对被请求的文件单独替换 DACL。拒绝文件符号链接、非普通文件及多硬链接文件。不扫描或批量修复历史备份；捕获/恢复所请求的旧 raw、meta、cursor 文件在使用时修正。未触及的旧文件（包括直接外部读取或 shadow-search 读取的旧文件）不保证已修复，也无法撤回此前泄露的数据。不要把 shadow 指向混有其他文件的目录。

缓存信任同一用户和管理员不在进程运行期间原地改写 ACL；元数据核对不能发现同一文件上的 ACL 原地变更，也不能消除同用户/管理员并发改路径的全部竞态。SystemRoot/windir 必须指向可信 Windows 安装；文件系统须提供稳定文件身份并支持 Windows DACL，工具缺失或策略禁止运行时拒绝备份。Unix 仍使用目录 0700 / 文件 0600。切点、token/cap 策略、#27 根目录协调与重启口径不变。

离线门禁用 `npm run test:gate`。其中 Windows 权限测试用注入的文件系统和命令验证失败分支。真实权限另用两个 Windows 普通账户验证，分别检查写入、可读的对照文件和备份的读取结果。评分器的离线测试用 `npm run test:live-gate`。

## 1.1.1

1. Windows 上取 SID 和写权限不再走 PATH。固定调用 `%SystemRoot%\System32` 下的 `whoami.exe` 和 `icacls.exe`。环境变量不是盘符绝对路径时，这次备份直接跳过，不退回裸命令名。
2. 当时用 `/inheritance:r /grant:r` 替代 `icacls /restore`；后续双用户实测确认它保留其他显式 ACE，不能实现完整 allowlist。修正及验证限制见上面的 1.1.2 候选说明。
3. 权限失败不再把宿主打退出。这次备份不落盘，不退回 `chmod`，只提示一次。压缩照常进行。
4. 进程重启后补抓工具结果，只补最近 3 轮。已经记下的位置还在，就从那里接着记。记下的位置比当前日志还大，按重启口径补最近 3 轮，不从 0 把整份日志再扫一遍。
5. 一轮里有不少于 1000 token 的 `read`，这一刀只切这一轮，不把要留的后 3 轮短结果一起卷进去。这一轮里单个工具结果达到 3.2 万，只留指针。这一轮切不下来，才按原来的规则切更早的轮。
6. 65 万、4.8 万、3.2 万、`CHUNK_MIN` 1000、云端默认 `0.8` / `65536` / `8192`、`SPINE_THUNDER` 默认关闭，都没改。没有加「省下的必须盖过重写」这种新门槛。备份目录快满时仍是先扫再判断，这版没改，留到 1.1.2。

## 1.1.0

1. Issue #19 里下一轮输入回到 21 万到 24 万、前缀被打掉的那一刀，是切点走到了已有卡片左边。1.1.0 把最新一张卡片当成地板。往左走到卡片就停。切点右边还有更新的卡片，这一刀不切。已进缓存的前缀不再被后面的刀改写。
2. 同一次收尾可以连切，这是现有设计，没有改。改的是记账。以前每一刀都把尾巴算进重写，四刀就把同一段尾巴乘了四次。现在一次收尾只记一次：第一刀之后的前缀，减去后面几刀省下的。`dsh-live-compact stats` 的 `rewrite` 用这个数。逐刀明细在 shadow 目录的 `spine-cuts.jsonl`，只有序号、token 和切点，没有消息原文。
3. 没有加「省下的必须盖过重写」这种新门槛。加了会把同一次收尾里后面的刀切掉。65 万停切线、收尾停在 3.2 万、`CHUNK_MIN` 默认 1000、云端默认 `0.8` / `65536` / `8192`，都没改。`SPINE_THUNDER` 仍是默认关闭。
4. 今天桌面端长时间卡住，是每回合、每个工具结果都在拷贝整份会话日志，并反复计量。1.1.0 一个空闲回合只拷贝一次日志。工具结果到达时用已经记下的调用编号，不再为了查一次调用而拷贝整份日志。收尾循环复用这一次的任务和调用表。token 计量是开头一次，每真正切下一刀再测一次。没切的回合只测一次。切哪一段没改。

## 门禁和复测

`npm run test:gate` 已过。Windows 取权限、宿主不退出、重启只补最近 3 轮、长 `read` 只切自己那一轮，都在这道门禁里。65 万、3.2 万、`CHUNK_MIN` 1000、云端默认值没改。

这轮连的是插件版。10 组同一套 31 轮填日志，组内串行，两个模型同时开。原版 DSH 压缩对比留到 1.1.2。Coder 390 27B 这轮没跑，后补。测评图在下面，也在 [v1.1.1](https://github.com/Tranquillitatis-Lab/dsh-live-compact/releases/tag/v1.1.1)。

下面三张图沿用已完成的 1.1.1 实测数据；1.1.2 只更新运行时修复和门禁，图标题按当前发布版本标注。

看图时，先看日志题答对多少，再看首步缓存和压缩节省。首步缓存取每轮第一个 `step_end`，把命中 token 加起来，再除以这些请求的总输入 token。压缩节省是 `spine-cuts.jsonl` 里 `saved` 的合计。压缩轮次耗时是发生压缩的各轮总耗时之和，压缩操作本身为毫秒级。任务墙钟是从第 1 轮开始到第 31 轮结束的实际用时。结束上下文取最后一轮的 `totalTokens`，包含此前保留下来的内容。

DS V4.1 Flash 跑了 10 组，填日志 230/230，跳过 0。首步缓存 98.64%，压缩节省 65 180 token，总墙钟 36 分 18 秒。多数组结束在 3.5 万到 4.6 万 token。第 1 组读了 25 次全文，4 次压缩共节省 21 493 token，结束时仍有 282 871。第 2 组几乎只用 bash，只读了一次全文，未触发压缩，结束时是 37 781。图中的“含切割轮次墙钟”是整轮模型、工具和网络等待，不是插件小切耗时；小切操作本身为毫秒级。

GLM 5.3 Flash 用了同一个插件、同一套题。完整跑完的 7 组为 23/23；第 5、6 组连接失败；第 7 组前段连接失败，完成 14/23。有用量记录的轮次，首步缓存是 98.97%。第 1、2 组主要用 grep，未触发压缩，结束时分别是 39 511 和 29 987 token。第 4、9 组反复读全文，结束时分别是 285 535 和 281 515。GLM 图只展示插件实测；没有对应 stock 配对数据的地方不推断原版差值。

![插件版对比](docs/slide-112-overview.jpg)

![DS V4.1 Flash](docs/slide-112-ds.jpg)

![GLM 5.3 Flash](docs/slide-112-glm.jpg)

## 1.0.9

1. 云端和本地按当前配置里这一家的地址区分。请求头通常只有 provider 名。配置里的 `baseURL` 优先，没有再看官方 DeepSeek 和内置目录。公网地址按云端切，回环和内网按本地。读不到地址仍按本地。`SPINE_ENGINE=local` 或 `cloud` 可以强制指定。这不改官方大门的 headroom。
2. 官方大压缩的三项可以在启动前用环境变量覆盖：`SPINE_THRESHOLD_RATIO`、`SPINE_HEADROOM_TOKENS`、`SPINE_RETAIN_TOKENS`。云端默认仍是 `0.8`、`65536`、`8192`，不按地址改小。TUI 的 `/settings` 没有这一项。要改当前配置，直接改 `cordis.patch.yml` 里的对应字段。
3. 发版门禁是 `npm run test:gate`，不连模型。8 组 31 轮在 `test/live-fill`，要连模型。这两部分都在 GitHub 测试集里。
4. 测评分两个口径。云端看题对不对，以及每轮第一个 `step_end` 的缓存命中。本地看题对不对和切掉的 token。DS V4.1 Flash，8 组，184/184，跳过 0，缓存 98.22%，题末最高 35334，切掉 97306，估算费用 $0.208。GLM 5.3 Flash，同一套 8 组，184/184，同一公式缓存 74.66%。Coder 390 27B，3 组 31 轮，填日志 69/69，切掉 20635。费用是离峰用量估算，不是账单。
5. 安装用 npm 的 `dsh-live-compact@1.0.9`。上不了 npm 时用镜像包 https://download.merkyorlynn.com/downloads/plugins/dsh-live-compact-1.0.9.tgz 。页面在 https://download.merkyorlynn.com/live-compact.html 。测评图在当时的 [v1.0.9](https://github.com/Tranquillitatis-Lab/dsh-live-compact/releases/tag/v1.0.9)。

![边做边压](docs/slide-cover.jpg)

![为什么非要等到 80%](docs/slide-why.jpg)

## 两场测评

两场不混在一张表里。150 道是编程短题，串在同一次对话里。20 题是 WebUniverse 长链路。

![150 题和 20 题](docs/slide-results.jpg)

![适用范围与不足](docs/slide-scope.jpg)

短题 150 道，Aider `polyglot-benchmark` `7e0611e`。Python、Go、JavaScript、Rust、Java 各 30 题，没有 C++，按字母序穿插。从 `python-affine-cipher`、`go-alphametics`、`javascript-affine-cipher`、`rust-accumulate`、`java-affine-cipher` 往下走。

| | 原版 | Live Compact |
|---|---:|---:|
| 通过 | 150/150 | 150/150 |
| 全程命中率 | 99.55% | 99.56% |
| 缓存命中 | 335.0M | 244.3M |
| 缓存未命中 | 1.498M | 1.088M |
| 费用 | $1.50 | $1.15，预热 0 |
| 上下文峰值 | 679K | 589K |
| 压缩 | 1 次，12.8 秒 | 145 刀，2.2 秒 |
| 墙钟 | 8,531 秒 | 6,105 秒 |

便宜约 23%。145 刀切掉约 474K token。峰值 589,414，结束 589,554，没到 65 万。墙钟 6,105 秒这轮只跑了插件一边，快出来的时间不能全算在插件上。

上面两场是 1.0.2 之前测的。1.0.2 没有重跑 150 题，也没有在真实超过 2 万 token 的会话里切过一刀。

## 失忆对比

1.0.5 对过一次失忆。同一会话、同样任务，真实 DeepSeek。先埋 13 条约束和 1 条报错，再灌 6 轮日志，然后不许读文件，凭记忆答题。每组 2 次，只说明方向。

| | 原版 | Live Compact |
|---|---|---|
| 15 道回忆题 | 15/15，15/15 | 15/15，15/15 |
| 违反约束 | 1 次轻微，0 | 0，0 |
| 日志中段 3 个细节 | 1/3；另一次 3/3，靠解压会话日志，多 10 次工具 | 3/3，3/3，查自己的备份 |
| 每次请求上下文 | 约 15K | 约 29K |

用户说过的约束两边都没忘。差别在工具输出里的细节。总花费在同一个量级。原版这次把摘要阈值调低，保证回忆前做过摘要。

长链路 20 题是另一场。原版第 15 题才做模型摘要，14.552 秒，切掉 520,460。压完上下文掉到 15.5 万，结束时又回到 433,844。插件 20 刀，74 毫秒，切掉 486,193。题末平均上下文 217,276，比原版 366,942 低 40.8%。结束上下文 323,726，比原版低 25.4%。题末采样命中率原版 99.87%，插件 99.90%。第 20 题那一跳原版 99.84%，插件 99.95%。采样命中率按每题末次请求的 token 加权，平均上下文取 20 个题末快照。

## 长填日志

1.0.6 跑了 8 组。每组 31 轮，其中 23 轮读一份 520 行日志，报告 WARN 条数和 NOTICE 原文。没有 NOTICE 就写 NONE。真实 DeepSeek。

![长填日志](docs/slide-fill.jpg)

| | 结果 |
|---|---:|
| 填日志回合 | 184 |
| 跳过工具直接报数字 | 0 |
| WARN | 184/184 |
| NOTICE | 184/184 |
| 假 NOTICE | 0 |
| 切过的会话 | 8/8，共 17 刀 |

8 组都切过，不是没压缩才碰巧对。这次提示没有「没有工具结果就不要给数字」。和早先一次 54/184 跳过工具的记录不是同一份日志重放。65 万停切线这版没动。

同一套题又跑了原版官方压缩。分数一样，费用一样，上下文更低。跳过工具两边都是 0，WARN 和 NOTICE 都是 184/184。费用按离峰用量估算，插件 $0.211，原版 $0.229，不是账单。题末上下文插件平均 2.6 万、最高 3.5 万；原版平均 4.4 万、最高 12.6 万。插件 8 组都在 3.5 万以内，原版有两组到了 8.0 万和 12.6 万。

![原版对比](docs/slide-stock.jpg)

`cordis.patch.yml` 是静态整块替换，不读这三个环境变量。要在这里改 `headroomTokens`，需直接改配置块，例如：

```yaml
- id: compaction-spine
  name: dsh-live-compact
  config:
    auto: true
    thresholdRatio: 0.8
    headroomTokens: 16384
    retainTokens: 8192
    compactionRetries: 0
```

## 1.0.8

同一套 8 组、184 个填日志回合。真实 DeepSeek。跳过工具 0，WARN 184/184，NOTICE 184/184。缓存命中 98.23%，1.0.6 是 97.88%，原版是 98.51%。题末平均 2.6 万，最高 3.6 万，最低 1.6 万。1.0.6 最高 3.5 万。原版最高 12.6 万。费用按离峰用量估算，1.0.8 是 $0.209，1.0.6 是 $0.211，原版是 $0.229，不是账单。切掉的原文 11.4 万 token。原版没有压缩，8 组题末加起来积累了 34.9 万。

![1.0.8 和 1.0.6、原版](docs/slide-108-vs.jpg)

卡片不再使用官方的 `<compacted-summary>` 和 `compact-checkpoint`。官方压缩会把那种节点当成上一版摘要再摘一次，切片摘要会越压越短。新卡片用 `spine-checkpoint`。已经写过的旧卡片仍会停住，不会再切一遍。

遇到已有卡片就停止往前扩。这是故意的。卡片已经换过一次，再穿过去会改掉已经进缓存的前缀。最新一段不够 1000，就跳过，不回头凑。

单个工具结果超过 3.2 万 token 才只留指针。默认不改。要自己调，启动前设 `SPINE_POINTER_TOKENS`，例如 `8000`。不按占比算。

## 1.0.7 长填日志

1.0.7 跑了同一套 8 组。真实 DeepSeek。184 个填日志回合都调用了工具。WARN 183/184，NOTICE 184/184，假 NOTICE 是 0。8 组都切过，一共 43 刀。卡片 43 张都有会话序号，没有备份路径。

差的 1 题是第 7 组第 4 轮。文件读了，模型把 NOTICE 那一行也算进 WARN，报了 8，日志里是 7。

![1.0.7 长填日志](docs/slide-107-fill.jpg)

和已发布的 1.0.6、以及上次同一套题的官方压缩比。跳过工具都是 0。费用按离峰用量估算，1.0.7 是 $0.249，1.0.6 是 $0.211，原版是 $0.229，不是账单。缓存命中 1.0.7 是 96.10%，1.0.6 是 97.88%，原版是 98.51%。题末上下文 1.0.7 平均 2.3 万、最高 3.1 万、最低 1.9 万，8 组都在 3.2 万以内。1.0.6 平均 2.6 万、最高 3.5 万。原版平均 4.4 万、最高 12.6 万，有两组到了 8.0 万和 12.6 万。切掉的原文，1.0.7 是 21.5 万 token，1.0.6 是 9.0 万。原版这一轮没有压缩，8 组题末上下文加起来积累了 34.9 万，最高一组 12.6 万。65 万停切线没动。

![和 1.0.6 比](docs/slide-107-vs106.jpg)

## 1.0.7 改了什么

1.0.7 安装地址是新的。1.0.2 到 1.0.6 的旧包还在原来的链接上。

- 云端和本地分开切。官方 DeepSeek 按公网地址切。服务商名含 strata，或地址是本机、私网、读不到，按本地切，不越过最后一条用户消息。
- 最后一条用户消息不进切段。较早的用户原文写成单行 JSON，留在卡片里。
- 卡片指针是会话日志的事件号，不写备份文件路径。最近 3 个已结束的工具轮仍留原文。
- 单个超过 3.2 万 token 的工具结果只留序号指针，并连同对应调用一起换掉。
- 备份默认上限 256MB。快满时仍删最老的。`SPINE_SHADOW_MAX_BYTES` 和 `SPINE_SHADOW_MAX_MB` 还能改。
- 切完可看累计：`dsh-live-compact stats`。估算按未命中输入 $0.15/M，不扣重写成本。
- 当前会话备份可以另查：`import { searchShadow } from "dsh-live-compact/shadow-search"`。插件自己不会去搜。
- 65 万停切线没改。

## 1.0.6 改了什么

1.0.6 安装地址是新的。1.0.2、1.0.3、1.0.4、1.0.5 的旧包还在原来的链接上。

- 配置报错不再被盖成「服务已被注册」。装不上时能看见原来的原因。
- 备份按会话分目录。卡片只指向这一份文件所在的目录。
- 报错优先进卡片。最近 3 个已经结束的工具轮留在原来的调用和结果里，结果不截短。更早的轮才收成卡片。
- 助手说的「已提交 / 已发布」不进硬行。卡片只记有调用编号的工具事件，不靠词表。
- 后台任务照常切。没结束的登记在卡片上，之后的文件以磁盘为准。失败的 kill 不会被记成已结束。
- 工具原文在官方修剪前按调用编号落盘。卡片给路径、哈希和字节数。写失败就写无完整备份，不留悬空路径。
- 65 万停切线没改。窗口更大时，过了 65 万仍会停掉小切。

## 1.0.5 改了什么

1.0.5 安装地址是新的。1.0.2、1.0.3、1.0.4 的旧包还在原来的链接上。修的是 1.0.4 实测里的五处：

- 预设不再硬等 gate。gate 加载失败时，网页预设不会卡在等待。换包前先试加载，失败就保留原版名字。
- 换上之后带上 0.8、65536、8192。预设里已有的配置优先。
- 预设 id 写在外层或内层都能换。standard、ptc、cordis、minimal 在 0.2.1-rc.5 上都会换。TUI 仍不碰。
- 命令输出只有结构信号才标成报错原文：`isError`、非 0 退出码、`[stderr]`、`[exit code: N]`、`[Command finished with exit code N]`、`exit_code=N`、ptc 结果里的 `"exitCode": N`。证据不够就标状态未知，留原文末尾几行。
- 长输出要先把备份写成功，卡片才指向那个文件。写失败就不切，也不指向一个还不存在的文件。
- 备份写成一个确定的文件，编号不存在共享引擎上。卡片里写这次备份的实际路径。
- 官方工具结果修剪器裁掉的内容不进这份备份。备份默认上限 256MB。满了先删最老的，删不出空间才不切。
- 外壳先加载。引擎装不上时，这一会话不挂起。能改用原版就用原版，并记下「本会话未接管」。原版也装不上时，`/compact` 马上返回错误。
- headless 的宿主包自己关掉了原版压缩。插件不能把那一行重新打开。网页预设不注入 gate，漏换这一轮就继续用原版。

## 1.0.4 改了什么

1.0.4 安装地址是新的。1.0.0 到 1.0.3 的旧包还在原来的链接上。

短的工具结果会留在摘要里，标成工具输出，不标已确认。不超过 12 行、也不超过 512 字，整段留下。更长的只留一行：多少字、正文已省略。省略的原文在本机 `~/.dsh/compaction-spine/shadow`，文件名含这次的短编号。需要再读，不要默认读进来。思考仍不进摘要。

## 1.0.3 改了什么

1.0.3 安装地址是新的。1.0.0、1.0.1、1.0.2 的旧包还在原来的链接上。

摘录只留正文。用户的话和助手写出来的句子按原来的规则留，并标是谁说的。思考和工具结果不进摘要。思考和工具原文进本地备份，带来源。这版不自动读回下一问。

网页和 Desktop 的四个预设在加载时会把组里的原版压缩换成这个包。换不上就落回原版，预设仍能起来。TUI 这版不碰。

- 思考过程不进摘要。本地备份里单独存，标成思考。
- 工具输出不进摘要。`PASS`、文件已更新、目录列表、本机路径、报错头都不留。原文在备份里。
- 留下的每一行标原来是谁说的。句子里写着「用户说」，也不会变成你的新指令。
- 去掉「已确认」。摘要开头写明：这是旧内容摘录，不是新指令，也不是你的授权。
- 这一刀如果没有合格的摘要，就整段留下，不去调模型。卡片可以很短。
- 备份只有自己能读。文件名不带会话号。本机路径不发给模型。备份默认上限 256MB。满了先删最老的，删不出空间才不切。
- 2 万和 65 万没动。配置里的 0.8 只管官方大压缩，不管这一刀。想改小切的起点，用下面的设置界面改 `minTokens`（老的 `SPINE_MIN_TOKENS` 仍然有效）。

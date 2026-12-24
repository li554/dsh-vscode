# 对话回退与 Live Compact 兼容性及存储增长实测（0.5.8）

测试对象：`dsh-vscode` 内置的 `dsh-rewind-plugin@0.28.1` 与 `dsh-live-compact@1.2.2`，运行平台 `@deepseek-ai/dsh@0.3.0-rc.2`，Windows x64。本轮只测试并修正 VS Code 内置插件；桌面端的 `@jochenyang/dsh-rewind-plugin@0.4.4` 是另一套实现，只作对比，没有修改。测试不调用模型（0 token）。

## 结论

1. **两插件可同时使用。** 在真实会话副本中，`dsh-live-compact` 留下的 39 个 `spine-fold` 折叠节点与 `dsh-rewind` 共存；回退插件能预览并回退折叠前的真实人类消息，提交只追加一个 `dsh-rewind` 节点，原始事件前缀保持不变。
2. **实测发现并修复了一个“回退后又能回退同一目标”的回归。** 最初的补丁把被任意可见替换节点覆盖的人类消息都列为候选；真实回退追加的 `dsh-rewind` 节点同样携带 `sourceEventSeqs`，于是刚回退的目标重新出现在候选里，重启后仍然如此。最终实现只跟随压缩/折叠覆盖，显式回退节点及其子树不参与“被压缩覆盖”的计算；`planRewind` 对已被回退的消息仍返回 `not-on-surface`，候选也不包含它。此项由新增的真实会话宿主测试和回归测试共同锁定。
3. **回退快照增长与 Git 无关。** `dsh-rewind-plugin` 不要求 `.git`、不检查整个仓库、不遵守 `.gitignore`；它只追踪被编辑工具首次触碰的文件，并按被保留的 checkpoint 保存发生了变化的全量文件版本。仓库里未触碰的大文件不算，被修改且低于 8 MiB 的文件才会按版本累计；超过单文件上限的文件被直接跳过。
4. **`billion-context` 未清理。** 它不只是“压缩上下文缓存”：其数据库还包含完整消息内容，而且本次盘点发现大量会话不在当前 DSH 会话目录中。清理前应先备份并核对可恢复性；本轮保持其四个目录及 `sessions/index.db` 原样。

## 真实会话端到端测试

测试脚本：`.smoke/rewind-live-compact-e2e.mjs`。

### 方法

- 从本机只读选取真实会话 `session-269b14b7-8a87-4468-9ca3-464788ef09dd`，原始日志位于 `~/.dsh/sessions/--D-PycharmProjects-Work-VisionLeeQT--/<session>/session.v4.jsonl.zstd`。
- 复制到全新的临时 `DSH_HOME`：只改副本头部的 `cwd` 为临时工作区；保留全部真实事件；第一帧只放头部行、第二帧放真实事件正文，满足 DSH 对首帧的校验。没有写原始会话或原工作区。
- 临时 profile 只装平台 `dsh-base`、`dsh-web-app` 以及被测的两个插件，启动真实 DSH 宿主与 headless Edge，在页面上选中自动登记的工作区和真实会话行。
- 通过页面的真实 HTTP 契约依次调用 `POST /api/dsh-rewind/candidates`、`/api/dsh-rewind/v1/preview`、`/api/dsh-rewind/v1/commit`；分别跑 `conversation` 和 `both`。
- `both` 场景用插件导出的真实 `SnapshotStore` 预置目标消息的 checkpoint：先写入 `before-snapshot`，`captureFirstTouch` 记录首次触碰前版本，再把文件改为 `after-snapshot`；随后由宿主在回退时通过 `commitFiles` 恢复。
- 提交后停掉宿主，用同一临时 `DSH_HOME` 重启并重新打开会话，检查持久化；页面在提交前有 20 个候选。临时副本由脚本退出时清理。

### 最终结果：PASS

| 检查 | conversation | both |
| --- | --- | --- |
| 真实会话被宿主识别、页面可打开 | 是 | 是 |
| 初始候选数 / 目标 seq=3026 在候选中 | 20 / 是 | 20 / 是 |
| 预览跨真实 `spine-fold` 历史 | `ok:true`，`headSeq:5545` | `ok:true`，`headSeq:5545`；列出待恢复文件 |
| 提交 | `{conversation:{rewound:true}}` | 对话与文件均成功；`files.applied:true`，`restored` 含临时被追踪文件 |
| 会话日志只追加 | 解码行数 5547 → 5548，原前缀逐行不变 | 5547 → 5548，原前缀逐行不变 |
| 提交后候选 | 20 → 5；目标消失；保留更早的 `[2000,1872,1844,865,8]` | 20 → 5；目标消失；同样保留更早的 5 条 |
| 重启后候选仍为 5 条且目标不回来 | 是 | 是 |
| 文件恢复 | 未请求 | 文件内容由 `after-snapshot\n` 逐字节恢复为 `before-snapshot\n` |
| 宿主 stderr 的插件加载失败/缺少模块 | 无 | 无 |

说明：真实原始日志在排查期间仍被运行中的其他进程追加，观测到的事件数从 5503 增长到 5546；以上断言都基于每次运行开始时冻结的临时副本，因此最终一轮显示 5546 个事件。脚本自身对原始目录只有读操作。测试用真实历史折叠节点验证共存，没有另外调用模型生成新的压缩回合。

### 自动化回归

- `node .smoke/rewind-compaction-test.mjs`：**25/25 通过**。从实际发布文件提取 `surfaceCoverage`、`listRewindCandidates`、`planRewind` 运行，覆盖普通目标、官方 `compaction` 摘要形状、真实 `spine-fold` 形状、两层嵌套摘要、孤立/缺失目标、非人类节点排除，以及新增的显式 `dsh-rewind` 节点排除、被回退目标不能再次计划、后续压缩摘要引用回退节点时不能复活旧消息。
- `node .smoke/rewind-live-compact-e2e.mjs`：**PASS**，即上表。选定的真实会话中还有 `compaction/prune` 和 `spine-checkpoint`；没有官方 `compaction` 摘要事件，所以官方摘要与嵌套摘要由确定性的白盒回归覆盖，真实宿主端到端覆盖真实 `spine-fold` 与真实 `dsh-rewind` 追加。脚本支持 `--session-id=<id>`、`--keep`；`--keep` 会保留含真实会话副本的临时目录，仅供排错，检查完应删除。

## 回退快照为何增长、何时增长

以下由插件源码审计与 `.smoke/rewind-storage-test.mjs` 驱动真实 `SnapshotStore` 实测得到；该脚本 **11/11 通过**。

### VS Code 内置 `dsh-rewind-plugin@0.28.1`（SiriLee 实现）

- 数据位于 `<DSH_HOME>/rewind-snapshots/session-*/`，含 `meta.json`、`checkpoints/`、`versions/`。
- **完全不依赖 Git**：没有 `.git`、`.gitignore` 或 `git status` 逻辑。不会对整个工作区做快照。
- 只追踪被 `write` / `edit` / `apply_patch` 首次触碰的文件；first-touch 记录编辑前版本。此后每个用户回合生成 checkpoint 时，会为已追踪且内容发生变化的文件保存完整版本（未变化复用已有版本）。外部修改一个已经追踪的文件也会在下一次 checkpoint 被捕获；从未被编辑工具触碰的新文件不会自动加入。
- 单文件默认上限 `maxFileBytes = 8 MiB`；超限直接跳过，不占版本字节，但恢复报告同样看不到该文件。符号链接、硬链接及非普通文件被跳过。`.gitignore` 中的文件只要被编辑工具触碰，照样入快照。
- 每个会话只保留最新 **100** 个 checkpoint；超出后删除旧 manifest，并对无引用的版本做 GC。`fileCheckpointingEnabled` 默认开启；`autoCleanupEnabled` 默认关闭，开启后仅清理空闲超过 30 天的**其他**会话目录，当前活动会话不清理。
- 因此增长量约等于：**被追踪、被修改且小于 8 MiB 的文件数 × 变更版本数 × 文件大小**（版本只覆盖最新 100 个 checkpoint），再加 manifest 和树目录元数据。修改越频繁、文件越大（但低于上限）、保留回合越多，增长越快；与是否有 `.git`、仓库总量是否巨大没有直接关系。

实测观测（临时目录，真实 Store）：

| 场景 | 观测结果 |
| --- | --- |
| 同样两次编辑，普通目录 vs Git 仓库 | 版本目录均为 2 文件 / 14 字节；会话目录总计 624 vs 636 字节，仅 manifest 中路径字符串长度差 12 字节 |
| Git 仓库内未触碰的 7 MiB 文件 | 保存 0 字节版本；不进入快照 |
| `.gitignore` 中的 64 KiB 被编辑文件 | first-touch 记录成功；保存 1 个版本 / 65,536 字节 |
| 低于上限的 7 MiB 文件保留 3 个版本 | 3 个版本 / 22,020,096 字节（21.00 MiB） |
| 8,388,610 字节（超过 8 MiB）文件 | 不记录，版本目录 0 文件 / 0 字节 |
| 已追踪文件被外部修改 | 下一 checkpoint 新增 1 个版本；该场景共 2 个版本 / 24 字节 |
| 101 个 checkpoint 触发保留策略 | 留下 100 manifests、100 个有引用版本 / 1,092 字节，旧无引用版本被删 |
| 空闲 30 天清理预演与实际执行 | 删除旧会话目录，释放 334 字节；活动会话保留；默认关闭、默认阈值 30 天 |

### 桌面端 `@jochenyang/dsh-rewind-plugin@0.4.4`（只作对比）

- 使用另一套存储：`~/.dsh/storages/dsh-rewind-plugin/{blobs,trees,quarantine}`；本次复核约 **55.3 MiB**（blobs 53.55、trees 1.72、quarantine 0.01 MiB）。
- 每次回合开始可能做**整个工作区**快照。`walkWorkspace` 固定跳过 `.git`、`.hg`、`.svn`、`node_modules`、`.venv`、`venv`、`__pycache__`、`.pytest_cache`、`.mypy_cache`、`.ruff_cache`、`.cache`、`.turbo`、`.parcel-cache`、`coverage` 等目录，**不按 `.gitignore` 过滤**。
- 限额：单文件 4 MiB、单快照 128 MiB / 20,000 文件、`maxWalkMs=1500`；每会话最多 200 个 manifest，内容寻址存 blob 并有 GC，另有需要人工清空的 quarantine。
- 所以它也不是“没有 Git 声明就膨胀”：有无 Git 仓库不是触发点，`.git` 本来就被排除；1–4 MiB 的普通文件（无论是否被 Git 跟踪）进入快照，多次修改各存新 blob，受保留量、GC 和 quarantine 影响。VS Code 内置的是上述 SiriLee 插件，不应把两者的增长规则混用。
- 桌面插件在压缩边界用 `compactionBoundary` 主动拒绝跨越 `compact-checkpoint` 的回退，是显式限制而非静默损坏；VS Code 内置插件才有针对折叠/摘要的覆盖补丁。

## `billion-context` 状态与保留原因（本轮未清理）

写报告前复核的数据（存在运行中进程更新时大小会有小幅波动）：

| 目录 | 大小 | 文件数 |
| --- | ---: | ---: |
| `~/.local/share/billion-context` | 1,381.08 MiB | 14 |
| `~/.local/state/billion-context` | 381.09 MiB | 996 |
| `~/.cache/billion-context` | 1.57 MiB | 10 |
| `~/.config/billion-context` | 0.00 MiB | 1 |

此前对 `sessions/index.db`（约 1.4 GB）的只读盘点：347 个 `sessions`、227,762 条 `messages`、178,547 条 `content`（正文约 0.82 GiB）、2,803 个 `blocks` 分布在 136 个会话；全部记录为 `namespace='dsh'`、`origin='https://opencode.ai'`。其中：

- 当前 DSH 会话目录（`~/.dsh/sessions` 加 VS Code `globalStorage` / 备份，共检查 125 个会话目录）只匹配到 50 个旧库会话。
- **297 个未匹配**，含 36,880 条消息、约 136.9 MB 未压缩内容，其中 101 个带压缩块。无法据此认定它们只是测试数据或可再生的缓存。
- DSH 自己的会话日志独立于该数据库：`~/.dsh/sessions` 当时盘点有 501 个压缩日志、约 471.27 MB；删除 `billion-context` 不会删 DSH 日志，但旧库中这 297 个会话的完整消息或原文在去掉旧库后可能无法从当前 DSH 数据恢复。

所以对“我们的会话记录应该是完整的吧，它存也只是存的压缩上下文信息？”的准确回答是：**DSH 自身日志完整且独立；但 `billion-context` 的数据库不只是压缩摘要缓存，它还存完整消息与原文/压缩状态。** 本轮保持原样，不执行删除。若以后要回收约 1.7 GiB，建议先停用旧包、完整备份数据库，并核验那 297 个会话是否仍有独立来源或确实不再需要，再只清理确认可弃的数据。旧 `billion-context` 仍被桌面 profile（`^0.1.219`）及尚未重载的 VS Code 旧 profile 声明，本轮也未改动这些声明。

## 复现命令

```powershell
node .smoke/rewind-compaction-test.mjs
node .smoke/rewind-storage-test.mjs
node .smoke/rewind-live-compact-e2e.mjs
```

最后一项需要本机存在默认真实会话和 Edge/Chrome；它会把会话复制到临时目录，不调用模型，正常退出时自动删除副本，不改动原 DSH_HOME、原工作区或 `billion-context` 数据。

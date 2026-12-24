# DeepSeek Harness for VS Code

[![version](https://img.shields.io/badge/version-0.5.10-blue.svg)](package.json)
[![license](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)
[![platform](https://img.shields.io/badge/platform-%40deepseek--ai%2Fdsh%200.3.0--rc.2-4b5563.svg)](docs/upgrade/0.3.0-rc.2-deltas.md)
[![vscode](https://img.shields.io/badge/VS%20Code-%E2%89%A51.105-007ACC.svg)](https://code.visualstudio.com/)

在 VS Code 侧边栏里运行完整的 DeepSeek Harness（DSH）：对话、子代理、内置生态插件、SSH、三层记忆、上下文分析、上下文压缩、Git 管理、元素批注、过程播报与插件管理，开箱即用。扩展自带运行时、网页前端和插件，用户机器不需要额外安装 Node.js、npm、pnpm 或 Python。

当前构建面向 **Windows x64**，平台版本为 `@deepseek-ai/dsh@0.3.0-rc.2`（与 DSH NEXT 2.0.28-next 内置底座一致）。

## 恢复机制截图

![启动失败时的恢复视图](docs/images/recovery-view.png)

> 宿主已经启动但界面未就绪、或启动阶段失败时，Webview 内会显示上面的恢复视图。截图由 `.smoke/readme-recovery-shot.cjs` 从真实的 `shellHtml()` 与 `recovery` 消息渲染生成，包含「恢复健康配置 / 修复随附插件 / 检查本地服务 / 重试启动 / 查看日志」五个入口。

## 功能特性

- **VS Code 原生侧边栏面板**：内嵌完整 DSH Web 界面；宿主运行在 OS 分配的随机端口，扩展在本地回环端口上提供鉴权中转代理，启动令牌不会进入 Webview。
- **内置生态插件**：随附自动续写、对话回退、上下文分析（`dsh-context`）、上下文压缩（`dsh-live-compact`）、Flash 精简预设、三层记忆、SSH、Git 管理、架构图 Skill、右侧栏工作台、元素批注、过程播报、归档管理、中文界面（默认停用）等插件，无需联网安装。
- **随附插件可管理**：在插件页「已安装 → 已安装插件」中启停或卸载随附插件；状态记录在 profile 的 `.dsh-vscode-baked.json`，可用命令恢复。
- **崩溃恢复与本地服务自检（0.4.9 / 0.4.10）**：启动成功后保存健康配置快照；启动失败、插件加载失败或界面超时未就绪时打开恢复视图，可修复被改坏的随附插件、恢复最近健康配置、检查本地代理服务。
- **端口冲突自愈**：`dsh.port` 默认从 `37750` 开始；代理端口与 `dsh-annotate` 的 8 个预览端口组成一个 9 端口块，整块被占用时自动切换到下一空闲块。
- **dsh-annotate 元素批注**：右侧栏 Annotations 页签（`Ctrl+Shift+B`），支持本地开发服务器与工作区内的 HTML 文件（包括嵌套子目录）；在 `dsh-better-sidebar` 中打开 HTML 文件时，可直接点击标签栏的「页面批注」，或从 Annotations 的「侧边栏中打开的 HTML」入口进入。点击页面元素写批注、发送到输入框；自带 loopback 预览代理与 iframe 遮罩。
- **过程播报（0.5.1）**：内置 `dsh-plugin-progress-narration@0.2.12`，在对话输入框右侧提供气泡按钮，可切换「克制 / 标准 / 话多」三档说话密度，让模型干活时定期用一两句正文播报进度；可关闭；仅对主代理生效，不干扰子代理。
- **上下文洞察与费用估算（0.5.3）**：内置 `dsh-context@0.99.1`，提供侧栏「上下文洞察」仪表盘、会话「上下文」视图、`/context` 命令与子 Agent 家族；可查看 Token 组成、缓存命中率、每步用量、预估费用和 DeepSeek 余额。它不是压缩引擎，不与 `dsh-live-compact` 争用 `compaction-spine`，两者可以同时启用。
- **GitLab 变更请求与代码评审（0.5.4）**：内置独立的 `dsh-gitlab-shim` 插件，并默认启用平台官方 Forge 套件（工作树、GitHub/GitLab provider、代码评审面板）。该插件生成随扩展运行的 `glab` 包装器，离线实现 Forge 所需的 `auth` / `api` 命令，因此**机器上无需安装 GitLab CLI**；在 DSH 的 **设置 → GitLab 监控** 页面保存 GitLab 访问令牌（需要 `api` 权限）即可。原始 `dsh-forge-gitlab` 代码未被修改。
- **后台 GitLab 监控与 DSH 内弹窗（0.5.6）**：`dsh-gitlab-shim@1.2.0` 在宿主内独立轮询 GitLab（**默认每 15 秒**，可在 DSH 设置页调整开关和间隔），**不依赖 Forge 的变更请求页是否打开**；只要 VS Code 与 DSH 宿主在运行就会持续检查。它跟踪当前用户作为作者、指派人或评审人的开放 MR：新增评审请求、其他相关新 MR，或已跟踪 MR 的 head 提交变化时，把提醒持久化入队；DSH 页面可见时会在**当前任意页面的顶部弹出 DSH 通知条**（点击可打开 MR、可关闭，30 秒自动消失），不会调用 VS Code 通知。页面隐藏或重启时提醒保留到下次可见，首次轮询只建立静默基线，避免把已有 MR 全部提醒一遍。
- **上下文压缩（0.5.2）**：内置 `dsh-live-compact@1.2.2` 替代已移除的 `billion-context`，接管 `compaction-spine` 压缩引擎（`takeoverPresets: true`）；旧 profile 中的 `billion-context` 在升级后首次启动时自动清理。
- **对话回退与上下文压缩共存（0.5.8）**：`dsh-rewind-plugin@0.28.1` 能从 `dsh-live-compact` 折叠前的真实会话回退；候选与预览会追踪压缩摘要（含嵌套摘要）覆盖的原始人类消息，但已被显式回退的目标不会重新出现。真实回退只追加 `dsh-rewind` 节点，重启后仍生效。实测与存储增长规则见 [`docs/rewind-live-compact-compat.md`](docs/rewind-live-compact-compat.md)。
- **旧 profile 退役清理补强（0.5.9）**：`syncBakedPlugins` 现将 `billion-context` 等已退役插件同时从 profile 的 `dsh.profile.bundles`、`package.json` 的 `dependencies`、`node_modules` 与 baked 状态中清理；保留用户自己的依赖与第三方 bundle。即使 profile 已被旧版清理成“只剩 dependency 残留”，下次启动仍会删除，避免依赖协调把它重新加回启用列表。
- **宿主生命周期与旧进程清理（0.5.10）**：Windows 下 detached DSH 宿主改由轻量监督进程托管，通过 stdin 管道跟随扩展宿主生命周期。仅执行 **Restart Extensions** 或扩展宿主异常退出而 `deactivate()` 未完成时，管道关闭也会终止整个旧 DSH 宿主树，避免旧版本插件在后台继续运行。新版本首次启动还会审计同一 `DSH_HOME` 的旧式 detached 宿主：只清理父扩展宿主已消失的孤儿，仍由存活窗口持有的宿主不会被误杀。
- **Flash 精简预设（0.5.2）**：内置 `dsh-flash-presets@0.4.4`，提供 `flash-lean-ptc-v3-5` 与 `flash-lean-ptc-v3-5-balance` 两个 Flash Lean 预设，以及 `flash-sh` 工具和压缩/缓存集成（随包附带 win32 `flash-sh.exe`）。预设选择器共 7 个预设（5 个平台内置 + 2 个 Flash）。
- **`dsh-zh-kit` 默认停用（0.5.2）**：插件仍随扩展内置并在「已安装插件」中可见，但新装或首次升级后默认不启用，可在插件页手动打开；默认停用状态用 `<profile>/.dsh-vscode-defaults.json` 记录已应用的默认项，之后重启会保留你的启用选择。
- **内置浏览器页签（0.4.13）**：扩展默认启用平台 `ui-sidebar-browser`，右侧栏可以浏览 HTTP(S) 与 loopback 页面（Web profile 使用 sandbox iframe；拒绝嵌入的站点需改用外部浏览器；VS Code Webview 内访问本地端口仍受扩展声明的端口映射限制）。
- **数据与扩展隔离**：会话、设置、记忆与插件数据默认位于 VS Code 的 `globalStorage` 下的独立 DSH_HOME，升级或卸载扩展不会丢失会话；可用 `dsh.dshHome` 指向已有 DSH_HOME。

## 内置插件

插件随附在 `plugins/bundled/`（`_hostdeps/` 为共享第三方宿主依赖）。各随附插件启动前会移植到当前 profile，并在旧配置中自动清理已经退役的内置插件（如 `@canglongcl/dsh-web-review`、`@liustack/modlens`、`dsh-undo-savepoint`、`dsh-ppt-master` 等）。

| 插件 | 版本 | 说明 |
| --- | --- | --- |
| `dsh-client-auto-continue` | 0.24.0 | 请求被网络错误等非人为原因中断时自动续写 |
| `dsh-rewind-plugin` | 0.28.1 | 对话回退/撤销（`/undo`、消息行与头部回退按钮、fork 会话、按触碰文件保存完整版本并恢复；不依赖 Git、不按 `.gitignore` 过滤；本地补丁支持压缩折叠覆盖并排除已回退目标） |
| `dsh-context` | 0.99.1 | 上下文洞察与管理：侧栏仪表盘、会话上下文视图、`/context`、缓存命中率和费用估算；与 `dsh-live-compact` 可共存 |
| `dsh-live-compact` | 1.2.2 | 上下文压缩引擎（`compaction-spine` 接管）；替代已移除的 `billion-context`，不可与 `dsh-compaction-weave` 同时启用 |
| `dsh-flash-presets` | 0.4.4 | Flash 精简预设：`flash-lean-ptc-v3-5` / `flash-lean-ptc-v3-5-balance` 两个预设与 flash-sh 工具/压缩集成，随带 win32 `flash-sh.exe` |
| `dsh-mnemon` | 0.5.71 | 三层记忆（Runtime / Documents / Memory Spaces），含随附的 source / strategy / provider 兄弟包与本地 Mnemon 二进制（0.2.15） |
| `@linxin666/dsh-ssh` | 0.4.27 | SSH 远程：模型工具、设置页主机配置、Web 终端 / SFTP；仅出站连接（0.4.28+ 需要 DSH ≥0.3.0-rc.3，本版固定在兼容的 0.4.27） |
| `@duke-dsh-plugins/dsh-git-manager` | 1.7.2 | Git 工作区管理：status/diff、分支、提交历史、worktree 等 |
| `dsh-archify` | 0.1.0 | 架构图 / 流程图 / 时序图等 Skill |
| `dsh-better-sidebar` | 0.35.1 | 右侧栏工作台：文件、CodeMirror 编辑器、真实终端、Git、子代理与后台任务页。**浏览器页签由平台的 `ui-sidebar-browser` 提供，0.4.13 起由扩展覆盖层在 web profile 中启用** |
| `dsh-annotate` | 0.1.15 | 页面元素批注：本地 dev server 与工作区 HTML 文件预览、点击元素写批注、发送到输入框；与 better-sidebar 的 HTML 标签页打通（「页面批注」入口），支持嵌套静态页与 Windows 路径；预览服务使用固定端口池 |
| `dsh-plugin-progress-narration` | 0.2.12 | 过程播报：输入框右侧气泡按钮、三档说话密度与系统提示注入；本地适配 DSH 0.3 主代理识别（`session.header.origin`）、Schemastery 定位与插件头部注释 |
| `dsh-gitlab-shim` | 1.2.0 | 独立的 GitLab CLI shim 插件：为官方 Forge provider 生成 `glab` 包装器，实现 `auth status/login/logout` 与 `api`（REST/GraphQL 读写）；不修改 Forge 原始代码，无需安装 `glab`。另含 DSH「设置 → GitLab 监控」页、始终运行的后台 MR 监控（默认 15 秒）和 DSH 内提醒条；令牌保存在 `<DSH_HOME>/gitlab-cli/credentials.json`，监控设置保存在 `<DSH_HOME>/gitlab-cli/monitor-settings.json` |
| `@mlgbnb/dsh-archive-manager` | 1.0.10 | 归档任务列表 / 恢复 / 删除 |
| `dsh-zh-kit` | 0.1.2 | 中文界面与中文输入体验；**默认停用**，需在插件页手动启用 |
| `_hostdeps/` | — | 各插件共享的宿主依赖（ssh2、ws、zod、yaml、@xterm、@napi-rs/keyring、node-pty、schemastery 等），移植时扁平化进 profile 的 `node_modules` |

> `dsh-mnemon` 的 provider / source / strategy 成员包以兄弟包形式放在 `plugins/bundled/`，由各自 bundle 的 cordis patch 认领，不在 `BUNDLED_PLUGINS` 主列表中。

> `dsh-zh-kit` 是内置但默认停用的插件：新 profile 初始不启用；旧 profile 首次升级到 0.5.2 会被停用一次并写入 `<profile>/.dsh-vscode-defaults.json`，之后在插件页重新启用即可持久保留。

## 快速开始

### 安装

1. 在 VS Code 中执行 **Extensions: Install from VSIX…**，选择仓库根目录或发行页级别的 `dsh-vscode.vsix`；或使用命令行：

   ```bash
   code --install-extension dsh-vscode.vsix --force
   ```

2. 安装后执行 **Developer: Reload Window**（或重启 VS Code），让新扩展激活。
3. 点击活动栏中的 DeepSeek Harness 图标，或在命令面板执行 **DeepSeek Harness: Open**。

要求：VS Code ≥ 1.105；当前 VSIX 为 Windows x64 构建。首次启动或重新移植内置插件时会稍慢，属正常现象。

### 数据位置

- 默认 DSH_HOME：`<用户数据>/User/globalStorage/li554.dsh-vscode/dsh-home`（Windows 下通常是 `%APPDATA%\Code\User\globalStorage\li554.dsh-vscode\dsh-home`，Insiders 使用对应数据目录）。
- 可在设置中通过 `dsh.dshHome` 指向其他 DSH_HOME；留空使用默认值。
- 从旧发行者迁移数据可执行 **DeepSeek Harness: Migrate Legacy Home**。

## 命令

所有命令都属于 **DeepSeek Harness** 分类：

| 命令 | 说明 |
| --- | --- |
| **DeepSeek Harness: Open** | 打开 Harness 面板（按需启动宿主进程） |
| **DeepSeek Harness: Restart Host** | 结束并重启宿主，重建面板 |
| **DeepSeek Harness: Open in External Browser** | 在系统浏览器中打开带令牌的宿主地址（逃生通道） |
| **DeepSeek Harness: Show Host Logs** | 打开宿主 stdout/stderr 输出通道 |
| **DeepSeek Harness: Migrate Legacy Home** | 从旧发行者的 `globalStorage` 复制会话与设置 |
| **DeepSeek Harness: Restore Bundled Plugins** | 将全部随附插件重新标记为已安装，默认启用的插件同时启用；默认停用的插件（如 `dsh-zh-kit`）保持停用，随后重启宿主；总开关关闭时只恢复状态 |
| **DeepSeek Harness: Recover Bundled Plugins** | 从扩展内的原始副本强制修复已安装的随附插件文件，保留停用 / 卸载选择；不重置状态 |
| **DeepSeek Harness: Restore Healthy Configuration** | 恢复最近一次健康配置快照（仅配置，不含会话 / 记忆 / 插件数据），随后重启宿主 |

## 设置

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `dsh.openOnStartup` | `false` | 在受信任的工作区窗口启动时自动打开面板 |
| `dsh.cwd` | `""` | 宿主工作目录（agent 的 cwd），留空 = 首个工作区文件夹 |
| `dsh.dshHome` | `""` | 覆盖 DSH_HOME，留空使用默认 `globalStorage` 下的 `dsh-home` |
| `dsh.enableBakedPlugins` | `true` | 是否挂载随附的内置生态插件；关闭会停止挂载并重启宿主，但保留各插件的启用 / 卸载选择 |

> 高级配置：本地代理端口的基准值默认为 `37750`，扩展会读取 `settings.json` 中的 `dsh.port`（未在设置 UI 中暴露）；若该端口块被占用，会自动切换到下一个空闲端口块（每块 9 个端口：代理 + `dsh-annotate` 的 8 个预览端口）。
>
> 以上 4 项都是 VS Code 启动/工作区层面的设置，扩展在宿主启动前就需要读取，因此保留在 VS Code。**GitLab 令牌、后台监控开关和轮询间隔不在 VS Code 设置里**，而是在 DSH 的 **设置 → GitLab 监控** 页面；0.5.7 起不再在 VS Code 命令面板注册 GitLab 相关命令。

## 崩溃恢复与本地服务

### 1. 健康配置快照

- 宿主成功启动并通过本地服务检查后，扩展对以下 6 个配置 / 状态文件保存带 SHA-256 校验的快照：`profiles/web/package.json`、`cordis.patch.yml`、`cordis.yml`、`compatibility.json`、`.dsh-vscode-baked.json`、`.dsh-vscode-profile-patch.yml`。
- 快照保存在 `<DSH_HOME>/.dsh-vscode-recovery/checkpoints/<id>/snapshot.json`，最多保留 5 份，自动淘汰最旧的。
- 恢复前会把当前损坏配置备份到 `.dsh-vscode-recovery/broken/<时间戳>/`，然后按字节恢复快照文件；校验和不匹配的快照会被拒绝。
- **不会触碰**会话、记忆、插件状态目录、`node_modules` 或用户自己的项目文件。

### 2. 随附插件自愈

- 移植 marker（`<profile>/node_modules/.dsh-baked-marker.json`）除记录扩展版本、各包版本与**源**摘要外，还记录已移植 **目标** 目录的摘要。
- 若 profile 中的随附插件文件被 agent 或用户改坏（或目录/链接缺失），下次启动会比较目标摘要并自动从扩展内的原始副本重新复制；marker 解析失败时也会触发强制修复。
- **DeepSeek Harness: Recover Bundled Plugins** 会保留 `.dsh-vscode-baked.json` 中的已安装 / 已启用选择与 `dsh.enableBakedPlugins` 总开关，仅修复文件；`dsh.enableBakedPlugins=false` 时不会复制。
- 这只修复随附插件；用户自行安装的第三方插件、项目文件与用户配置快照之外的改动不在修复范围内。

### 3. 本地服务链路自检

- **端口块选择**：`dsh.port` 起始的一个 9 端口块若被占用（检测 32 个块），扩展会选择下一个整块空闲的端口，并写入代理端口、`DSH_PROXY_PORT` 与 `DSH_ANNOTATE_PREVIEW_PORTS`。
- **代理绑定失败**：`startAppProxy` 遇到 `EADDRINUSE` 会明确拒绝启动，不再把 Webview 指向占用该端口的未知进程。
- **启动校验**：宿主输出启动 URL 后，扩展先完成 token → Cookie 交换，再通过代理 `GET /` 探测页面（要求返回 200 且包含 DSH 前端标记）；启动阶段最多等待约 30 秒（20 × 250ms 重试，单次 2 秒超时）。失败信息会进入恢复视图。
- **运行期探测**：代理转发连续出现 3 次 401/5xx（15 秒内）会触发一次健康探测；探测失败时进入恢复视图。关闭宿主期间不会误报。
- **界面未就绪**：Iframe 加载后 25 秒内未收到 `dsh:app-ready` 会显示「宿主已运行但界面未就绪」错误；插件加载报错会先自动重载 2 次，仍失败则提示恢复。
- **跳过插件列表**：宿主 stderr 中的 `skipping profile bundle` 会被记录；启动失败时恢复视图的提示会附带被跳过的插件名，方便定位是哪个插件导致问题。

### 4. 恢复视图入口

恢复视图在上面的截图中展示，按钮行为如下：

| 按钮 | 行为 |
| --- | --- |
| Restore healthy config | 恢复最近一份健康配置快照；无快照时提示「No healthy snapshot has been saved yet」 |
| Repair bundled plugins | 从扩展源强制修复已安装的随附插件文件，并重启宿主 |
| Check local service | 通过代理重新探测本地 DSH 页面；失败时给出明确提示 |
| Retry start | 重新拉起宿主并重载 Webview iframe |
| Show logs | 打开宿主日志输出通道 |

对应命令：`DeepSeek Harness: Restore Healthy Configuration`、`DeepSeek Harness: Recover Bundled Plugins`。如果界面没有恢复视图、但插件本身有问题，可在命令面板用 `DeepSeek Harness: Recover Bundled Plugins`，或先关闭插件开关、执行 `Restart Host`，再卸载该随附插件。

### 5. 限制与边界

- 恢复机制是**失败检测与恢复**，不是常驻撤销：它不会自动回滚 agent 对项目文件、用户自行安装的插件或代码仓库的修改。
- 普通插件加载异常通常不会阻止宿主启动：平台会把失败的 bundle 加入 `skipped` 列表后继续启动，只有必需的启动入口/配置解析失败才会让宿主退出；宿主已启动但客户端白屏的情况由上述界面检测覆盖。
- 本地服务自检只验证本扩展启动的宿主与代理链路，不会停止或接管机器上其他进程的服务；端口被其他程序占用时优先换端口，无法换端口时显示恢复视图。
- 「修复随附插件」只覆盖扩展自带的随附插件，不会修复 `.dsh-vscode-recovery` 之外的 profile 数据；若手动修改了随附插件源码并希望保留，请勿对该插件执行修复。

### 6. 重新生成恢复视图截图

```bash
node .smoke/readme-recovery-shot.cjs
```

脚本会用 `vscode` stub 加载真实扩展的 `shellHtml()`，在 headless Edge/Chrome 中渲染 `recovery` 消息对应的界面，并覆盖写入 `docs/images/recovery-view.png`。

## 工作原理

1. 扩展以内置的 VS Code Electron 二进制作为 Node 运行时（`ELECTRON_RUN_AS_NODE=1`），fork 宿主：`dsh --profile web --port 0 --no-open`。宿主监听 `127.0.0.1` 上 OS 分配的随机端口。
2. 扩展解析宿主 stdout 的启动 URL，完成一次性的 `GET /?token=…` → Cookie 交换，再在本地回环端口启动转发代理（Windows 下不映射到 Webview 的直接跨源请求会丢失 Cookie，因此需要代理）。
3. Webview 通过 `WebviewPortMapping` 把固定的代理端口映射到扩展宿主；代理注入 Cookie 并清理会被 DSH 同源围栏拒绝的 `Origin` / `Referer` / `Sec-Fetch-*` 请求头。启动令牌不会暴露给 Webview。RPC mux 的 WebSocket `/api/remote.mux` 也由代理转发 upgrade。
4. 代理端口默认从 `37750` 开始；扩展还会把 `dsh-annotate` 的 8 个固定预览端口一起映射进 Webview，使 iframe 能访问本地批注预览。
5. 每次启动宿主前，扩展会同步随附插件到 `<profile>/node_modules`、清理已退役的旧内置插件、写入兼容性与状态文件；随后启动宿主。宿主输出 `client surface: N mounted of M shipped` 一行，用于查看客户端插件是否静默未挂载。
6. 预设由平台 bundle 提供（如 `@deepseek-ai/dsh-web-app`）；本扩展自 0.4.5 起不再内置自定义预设。

## 从源码构建

### 环境要求

- 日常打包 VSIX：Git、Python 3；打包直接使用仓库已提交的 `vendor/` 与 `plugins/bundled/`，不需要 Node.js / npm。
- 升级平台、重建 vendor 或运行冒烟测试：Node.js ≥ 24.22.3（或 ≥26.13.1，平台 `engines.node` 要求）、npm；本地 24.14.0 等更低版本不能用来安装 staging 或启动宿主测试，VS Code 自带的 Electron Node（当前 24.22.3）满足运行时要求。
- 当前构建目标为 Windows x64。

### 仓库结构

```
dsh-vscode/
├── src/extension.js          # 扩展入口：宿主 fork、代理、插件移植、恢复机制
├── plugins/bundled/          # 内置生态插件与 _hostdeps 宿主依赖
├── vendor/                   # DSH 平台闭包（已提交，打包时整体打入）
├── docs/
│   ├── images/recovery-view.png
│   ├── rewind-live-compact-compat.md
│   └── upgrade/
│       ├── 0.2.2-deltas.md
│       └── 0.3.0-rc.2-deltas.md
├── media/                    # 扩展与活动栏图标（DSH 官方鲸鱼图标）
├── .smoke/                   # 打包、平台补丁库、截图脚本与测试
├── package.json
└── dsh-vscode.vsix           # 生成的安装包
```

### 打包

```bash
python .smoke/pack.py
```

`pack.py` 在打包前会执行 `platform-patches.py verify`（平台补丁缺失/漂移则拒绝打包），并将平台中非 Windows 的 wasm 回退包（`libreoffice-kit-wasm`、`sharp-wasm32`）裁剪掉。当前产物约 **281 MB**（约 34,000 个文件），包含 README、恢复视图截图、`vendor/` 与 `plugins/bundled/`。打包后可用：

```bash
node .smoke/installed-boot.mjs --vsix=dsh-vscode.vsix
node .smoke/ui-boot-test.mjs --vsix=dsh-vscode.vsix
```

从 VSIX 内部启动宿主并在真实浏览器中验收。

### 升级平台（重建 vendor/）

```bash
# 1. 在仓库外干净安装 staging
mkdir .tmp-vendor/stage-<ver> && cd .tmp-vendor/stage-<ver>
printf '{"name":"dsh-vscode-platform-stage","version":"0.0.0","private":true,"dependencies":{
  "@deepseek-ai/dsh":"<ver>","@vscode/ripgrep":"1.18.0","@vscode/ripgrep-win32-x64":"1.18.0"}}' > package.json
npm install --no-audit --no-fund
# 2. 整体替换 vendor/node_modules（旧树可先备份）
# 3. 重导平台补丁：python .smoke/platform-patches.py verify → apply
# 4. 冒烟：plugin-compat → platform-api-scan → boot-test → extension-proxy-test
```

平台 0.3.0-rc.2 的破坏性变更、扩展适配与补丁裁决见 [`docs/upgrade/0.3.0-rc.2-deltas.md`](docs/upgrade/0.3.0-rc.2-deltas.md) 与 [`.smoke/platform-patches/NOTES-0.3.0-rc.2.md`](.smoke/platform-patches/NOTES-0.3.0-rc.2.md)；上一次平台升级的记录仍保存在 [`docs/upgrade/0.2.2-deltas.md`](docs/upgrade/0.2.2-deltas.md) 与 `.smoke/platform-patches/NOTES-0.2.2.md`。

## 测试与校验

| 脚本 | 作用 |
| --- | --- |
| `.smoke/platform-patches.py` | 校验 / 应用 `.smoke/platform-patches/` 中的 11 个平台补丁文件；打包前自动运行 `verify` |
| `.smoke/platform-api-scan.mjs` | 扫描内置插件对平台 `@deepseek-ai/*` 的具名 import，确认 vendor 仍导出；升级平台后先跑它 |
| `.smoke/plugin-compat.mjs` | 复刻平台兼容性闸门（`engines.dsh` / peer 范围），检查每个随附插件与平台 peer |
| `.smoke/selfcontained-plugins.mjs` | 校验 `plugins/bundled` 与 `BUNDLED_PLUGINS` 一致、被 patch 认领的兄弟包存在、`_hostdeps` 为真包、声明的图标文件存在 |
| `.smoke/bundled-patches.mjs` | 守护对内置插件的本地补丁：zh-kit 的 session source、rewind/compaction、auto-continue、dsh-annotate 预览端口池与 better-sidebar 标签页集成等 |
| `.smoke/rewind-compaction-test.mjs` | 从真实发布文件提取回退候选与计划函数，白盒验证普通目标、压缩/折叠覆盖（含嵌套摘要）、显式回退后不复活旧目标及错误语义（25 项断言） |
| `.smoke/rewind-storage-test.mjs` | 驱动真实 `SnapshotStore` 实测回退快照增长：有无 Git、`.gitignore`、未触碰大文件、8 MiB 上限、多版本、100 checkpoint 保留与 30 天空闲清理 |
| `.smoke/rewind-live-compact-e2e.mjs` | 把真实会话复制到临时 DSH_HOME，启动真实宿主与 headless 浏览器，验证跨 `spine-fold` 的候选/预览/回退、仅追加、重启持久化、`both` 模式的逐字节文件恢复（不调用模型） |
| `.smoke/host-lifecycle-test.cjs` | 验证 Windows DSH 监督进程在父进程被强杀后清理宿主与子进程树、自然退出码/输出转发；验证旧宿主审计只杀父进程已死亡的孤儿，不误杀仍由存活父进程持有的同 home 宿主 |
| `.smoke/annotate-html-test.cjs` | 验证 dsh-annotate 与 better-sidebar 的 HTML 集成：路径/Windows `file:` URL 转换、嵌套静态页扫描与 tab action 补丁 |
| `.smoke/progress-narration-test.cjs` | 验证过程播报插件的宿主逻辑（三档密度/别名、静默步数阈值、主代理与子代理范围、Schemastery 配置、动态模式）与客户端渲染（输入框入口、浮层、指针拖动/取消/点击提交） |
| `.smoke/check-hostdeps.py` | 检查随附插件宿主依赖能否从 `_hostdeps` / vendor / 嵌套依赖 / 兄弟包解析 |
| `.smoke/boot-test.mjs` | 用临时 `DSH_HOME` 启动真实宿主，断言首页、客户端插件 URL、预设名单与退役预设清理；`--electron` 使用 VS Code 的 `Code.exe` |
| `.smoke/ui-boot-test.mjs` | 用 VS Code 运行时 + headless Edge/Chrome 对 VSIX 或源码树做真实浏览器验收（已安装插件开关/卸载控件、DSH 设置中的 GitLab 监控页、后台提醒条、页面渲染、0 个 console error、跳过条目检查） |
| `.smoke/installed-boot.mjs` | 解包真实 `.vsix`，从包内 `vendor/` + `plugins/bundled/` 启动宿主验收 (`--from-repo` 用源码树) |
| `.smoke/extension-proxy-test.cjs` | 用 stub `vscode` 跑真实 `activate()`，验证代理首页 200、未知 `/api` 通道不被 401/403、WebSocket upgrade 返回 101 |
| `.smoke/baked-state-test.cjs` | 验证随附插件状态文件：默认启用集合、`dsh-zh-kit` 默认停用与旧 profile 一次性迁移、用户重新启用持久化、停用/启用持久化、卸载删除目录、总开关保留选择、恢复命令、用户依赖不被改写；并验证旧 profile 的退役插件从 `dependencies`、`bundles`、目录与状态一并清理，以及只余 `dependencies.billion-context` 的残留也能清除 |
| `.smoke/recovery-test.cjs` | 验证健康配置快照 save/latest/restore、5 份环形上限、SHA-256 校验、损坏备份、恢复视图与消息协议 |
| `.smoke/recovery-ui-test.cjs` | 验证启动失败经 `webview.postMessage` 发送 `recovery` 消息、`shell-ready` 重发、无快照时的恢复提示 |
| `.smoke/service-recovery-test.cjs` | 验证代理端口块避让、`EADDRINUSE` 明确拒绝、代理 `/` 健康探测、恢复命令贡献声明 |
| `.smoke/plugin-repair-test.cjs` | 在临时 profile 移植真实插件并篡改目标 `package.json`，验证目标摘要失配触发重新复制、`forceRepairBundledPlugins` 尊重总开关与安装状态 |
| `.smoke/legacy-cleanup-test.cjs` | 复现各类升级残留，验证旧插件/旧预设清理（含 `billion-context` 在 bundles 与 dependencies 双残留）且会话、记忆、用户数据与在用插件状态不变 |
| `.smoke/profile-overlay-test.mjs` | 验证 web profile 覆盖层（启用 `ui-sidebar-browser`、不再固定目录选择器）、`--patch` 合成顺序、`--dump-config` 合成结果，且不修改用户自己的 `cordis.patch.yml` |
| `.smoke/gitlab-shim-test.mjs` | 以本地模拟 GitLab 验证内置 shim 的 `auth login/status`、REST/GraphQL、`-i` / `X-Total`、写入、错误状态映射，以及 `execa` 经 PATH 调用生成包装器 |
| `.smoke/gitlab-monitor-test.mjs` | 验证后台监控首次静默基线、新提交/新 MR/新评审请求事件、重复轮询去重、提醒确认持久化、移除令牌后重置基线、15 秒默认间隔与最小间隔钳制 |
| `.smoke/gitlab-shim-host-test.mjs` | 启动真实 DSH 宿主，挂载独立 shim 与官方 Forge bundle；确认 Forge GitLab provider 经插件生成的 `glab` 包装器访问模拟 GitLab，不依赖系统 `glab`；同时验证后台监控在无变更页/无浏览器时主动轮询、DSH 凭证/监控设置路由（保存与清除令牌）、提醒队列及 VS Code 不再贡献 GitLab 命令 |
| `.smoke/readme-recovery-shot.cjs` | 用真实 `shellHtml()` + headless 浏览器重新生成 README 的恢复视图截图 |

## 常见问题

**问：面板空白 / 一直停在 Starting… 怎么办？**
答：先看是否出现恢复视图或错误页；执行 **DeepSeek Harness: Show Host Logs** 查看宿主输出。可尝试恢复视图中的 **Check local service**、**Retry start** 或命令 **DeepSeek Harness: Restart Host**；若问题由改坏的随附插件引起，执行 **DeepSeek Harness: Recover Bundled Plugins**；若配置被改坏，执行 **DeepSeek Harness: Restore Healthy Configuration**。

**问：宿主真的启动了吗？普通插件出错会拖垮宿主吗？**
答：平台的 `loadProfileDirectory` 会捕获 bundle 的解析/兼容/补丁错误，把插件加入 `skipped` 后继续启动；只有必需的启动入口或配置解析失败才会阻止宿主启动。所以「插件有问题」通常表现为插件被跳过、界面插件加载失败或白屏，而不是宿主退出。扩展会把跳过插件的名字附在启动失败提示里，并在 25 秒内界面未就绪时显示恢复视图。

**问：恢复机制能恢复哪些东西？**
答：三类：① 6 个 profile 配置/状态文件（最多 5 份健康快照）；② 被改坏或丢失的**随附**插件文件（从扩展原始副本强制复制，保留停用/卸载状态）；③ 本地代理服务不可达时的端口探测与提示。它不会回滚会话、记忆、项目文件、用户自行安装的插件，也不会常驻撤销 agent 的改动。

**问：端口被别的本地服务占用了怎么办？**
答：代理与 `dsh-annotate` 预览使用 9 端口块；被占用时会自动换到下一个空闲块并写入日志/通知。若配置的 32 个块都不可用，`startAppProxy` 会明确报错，不会把 Webview 指向占用端口的进程；可在设置中调整高级项 `dsh.port`（`settings.json`）后重启宿主。

**问：宿主已启动但界面提示无法就绪/本地服务异常？**
答：先确认没有其他进程占用代理端口；在恢复视图点 **Check local service** 或 **Retry start**。如果是 agent 修改随附插件源码导致，点 **Repair bundled plugins**；如果改的是 profile 配置，点 **Restore healthy config**。修复后仍不行，可检查日志中的 `skipping profile bundle` 与 `client surface` 行。

**问：VS Code 里有内置浏览器页签吗？**
答：0.4.13 起有。`dsh-better-sidebar` 自身不提供浏览器，右侧栏浏览器页签来自平台 `@deepseek-ai/dsh-client-ui-sidebar-browser`；扩展生成的 `.dsh-vscode-profile-patch.yml` 会把 `ui-sidebar-browser` 设为 `disabled: false`，因此在 web profile 中默认启用。Web 使用 sandbox iframe，拒绝 iframe 嵌入（`X-Frame-Options` / CSP）的站点无法加载，需改用外部浏览器；VS Code Webview 内访问 loopback 本地端口仍受扩展声明的端口映射限制。

**问：GitLab 变更请求 / 代码评审能用吗？需要安装 `glab` 吗？**
答：0.5.4 起可直接使用，**不需要安装外部 `glab`**。扩展自带独立插件 `dsh-gitlab-shim`，为官方 Forge 的 GitLab provider 生成兼容的 `glab` 包装器；provider 的原始代码没有改动。打开 DSH 的 **设置 → GitLab 监控**（0.5.7 起从 VS Code 命令迁入），输入 `https://gitlab.com`（或自建 GitLab 地址）和有 `api` 权限的个人/项目/群组访问令牌，验证通过后会保存到 `<DSH_HOME>/gitlab-cli/credentials.json`，无需重启宿主；可在同一页面清除或替换令牌。自建主机验证成功后会通过 `glab auth status` 自动加入 provider 的服务主机，无需手改 `hosts`。内置 shim 只覆盖 DSH Forge 用到的 `auth` 与 `api` 命令，不是完整的 glab CLI；停用 `dsh-gitlab-shim` 后会回退为查找系统已安装的 `glab`。

**问：不在代码评审页时，GitLab 有新提交/新评审请求会提醒吗？**
答：0.5.5 起会，0.5.6 起默认每 15 秒轮询。`dsh-gitlab-shim` 在 DSH 宿主里启动独立后台轮询，不依赖 Forge 变更请求页或会话面板是否打开；只要 VS Code 窗口和 DSH 宿主在运行就继续检查。监控范围是当前 GitLab 用户作为**作者、指派人或评审人**的开放 MR，事件包括新的评审请求、相关新 MR，以及已跟踪 MR 的 head 提交变化（以 MR 的 `sha` 变化判定）。事件写入 `<DSH_HOME>/gitlab-cli/monitor-state.json` 的持久化队列；DSH 页面任意界面可见时，客户端插件在顶部弹出 DSH 内提醒（不调用 VS Code 通知，30 秒自动消失，也可点 × 关闭、点链接打开 MR）。页面隐藏、DSH 重启或 VS Code 暂时没有打开面板时事件不丢，重新可见后弹出。首次对某个主机/令牌轮询只建立静默基线，不会把已有 MR 全部弹一遍；网络失败不会破坏已有基线，后续周期继续重试。若 VS Code 整个应用关闭，则无法运行轮询或弹窗，重新打开后会基于持久化的上一次快照继续检测并补提醒（期间已关闭/合并而消失的 MR 不补提醒）。0.5.7 起在 DSH **设置 → GitLab 监控** 中可以启用/停用后台轮询并修改间隔（5–3600 秒，默认 15 秒），立即生效并保存到 `<DSH_HOME>/gitlab-cli/monitor-settings.json`；不建议继续大幅缩短，以免增加 GitLab API 限流风险。

**问：dsh-annotate 能批注本地 HTML 文件吗？**
答：可以。在 `dsh-better-sidebar` 中打开 HTML 文件后，点击标签栏的「页面批注」即可直接进入批注；Annotations 页签也会列出「侧边栏中打开的 HTML」以及工作区内的 HTML（包括嵌套子目录）和本地开发服务器。插件会为文件所在目录启动只读临时 loopback 静态服务并在 iframe 中加载，点击元素即可批注。工作区外的文件、非 HTML 文件不受支持；浏览器会阻止 `file://` iframe 注入，所以必须走预览服务。

**问：随附插件如何停用、卸载和重新安装？**
答：在插件页「已安装 → 已安装插件」中可使用包级开关和卸载按钮；卸载会删除该插件目录，但保留「已卸载」记录。恢复办法：执行 **DeepSeek Harness: Restore Bundled Plugins** 会把全部随附插件重新标记为已安装，默认启用的插件恢复启用（默认停用的 `dsh-zh-kit` 保持停用）；仅修复文件用 **DeepSeek Harness: Recover Bundled Plugins**。状态文件是 `<profile>/.dsh-vscode-baked.json`，不要通过手工删除它来「重装」。

**问：为什么 `billion-context` 不见了，或 `dsh-zh-kit` 默认是关的？**
答：0.5.2 起上下文压缩引擎换回 `dsh-live-compact`，并新增 `dsh-flash-presets`；旧 profile 中的 `billion-context` 会在启动时自动从 `bundles`、`package.json` 的 `dependencies`、`node_modules` 与 baked 状态清理（0.5.9 起同步阶段也直接清理依赖声明，不依赖后续兜底）。如果旧扩展进程是用 **Restart Extensions** 重启的，旧版 detached DSH 宿主可能在 `deactivate()` 完成前成为孤儿并继续使用旧插件；**0.5.10** 起宿主由与 stdin 管道绑定的监督进程托管，且首次启动会清理同 `DSH_HOME` 下父扩展宿主已消失的旧宿主，活跃窗口不受影响。首次升级仍建议执行 **Developer: Reload Window** 确保新扩展已加载；之后重启扩展即可。可在输出面板确认 `spawn supervised detached`、`stale host process removed`、`retired plugin removed: billion-context` / `retired plugin dependency removed: billion-context` 日志。`dsh-zh-kit` 仍然随扩展内置，但默认不启用；在插件页打开它的开关后即可使用，重启不会重置。若升级前你已手动启用过 `dsh-zh-kit`，首次升级到 0.5.2 会按新的默认值停用一次，之后可以重新开启并持久保存。

**问：升级扩展会丢会话或配置吗？数据存在哪里？**
答：不会。会话、设置、记忆与插件数据在 `dsh.dshHome` 指定的 DSH_HOME（默认 `globalStorage/li554.dsh-vscode/dsh-home`）中，与扩展安装目录无关。升级后旧 profile 中已退役的内置插件会按 `RETIRED_PLUGINS` 自动清理，但会话、记忆与你自己的快照/状态目录不会被该清理逻辑删除。

**问：为什么 VSIX 约 281 MB？**
答：平台闭包包含完整运行时、网页前端、Office 套件等依赖。`pack.py` 已剔除非 Windows 的 wasm 回退包（约省 75 MB），其余以体积换取零依赖、开箱即用。

**问：如何清理某个插件的旧副本或旧预设？**
答：内置插件退役通过 `src/extension.js` 的 `RETIRED_PLUGINS` 登记，下次启动宿主前会从 profile 的 `bundles` 和 `node_modules` 清理；旧 `.agent-presets/` 中本扩展早年写入的三个 id 也会被清理，用户自己的其他预设目录保留但不被平台扫描。

## 版本变更摘要

更早的 explore/平台升级细节保存在 git 历史、[`docs/upgrade/0.2.2-deltas.md`](docs/upgrade/0.2.2-deltas.md) 与 `.smoke/platform-patches/NOTES-0.2.2.md`；0.5.0 的平台升级见 [`docs/upgrade/0.3.0-rc.2-deltas.md`](docs/upgrade/0.3.0-rc.2-deltas.md)；这里是 0.4.x / 0.5.x 的关键变更：

| 版本 | 变更 |
| --- | --- |
| **0.5.10** | 修复仅 **Restart Extensions** 后旧 detached DSH 宿主可能继续运行旧插件的问题：Windows 宿主由 stdin 管道监督进程托管，父扩展宿主消失即终止整个宿主树；新版本启动时审计同 `DSH_HOME` 旧式孤儿宿主（仅父进程已死亡的）并清理，不影响活跃窗口；新增监督生命周期与孤儿审计回归 |
| **0.5.9** | 补强旧 profile 退役清理：`syncBakedPlugins` 直接移除退役插件的 `dependencies` 声明（原先仅靠后续 `pruneRetiredArtifacts` 兜底），与 bundles、包目录、baked 状态一起清理；新增旧 profile 多位置残留、仅依赖残留及真实启动清理回归；保留用户依赖、自定义 bundle 与全部会话数据 |
| **0.5.8** | 修复 `dsh-rewind-plugin` 候选遗漏压缩折叠前人类消息的问题，并在真实会话宿主测试中发现、修复显式回退目标重新出现的问题；真实日志跨 `spine-fold` 预览/回退、仅追加与重启持久化通过；文件快照增长规则实测记录于 `docs/rewind-live-compact-compat.md`；保留 `billion-context` 数据不动 |
| **0.5.7** | 将 GitLab 配置迁入 DSH：`dsh-gitlab-shim@1.2.0` 新增 **设置 → GitLab 监控** 页面，可验证/保存/清除访问令牌、启用/停用后台监控、修改轮询间隔；移除 VS Code 中新增的两个 GitLab 命令，VS Code 仅保留原有 4 个启动/工作区级设置；令牌和监控设置都由 DSH 插件宿主保存并即时生效 |
| **0.5.6** | 后台 GitLab 监控默认轮询间隔从 60 秒缩短为 **15 秒**，最低可配 5 秒；`dsh-gitlab-shim` 1.1.1；其余逻辑不变（仍为宿主后台轮询、DSH 内全局提醒条、首次静默基线、持久化队列） |
| **0.5.5** | `dsh-gitlab-shim` 升级至 1.1.0：宿主内独立后台轮询 GitLab（默认 60 秒，不依赖变更页，监控作为作者/指派人/评审人的开放 MR）；head SHA 变化、新评审请求、相关新 MR 持久化入队；新增 DSH 内全局 `shell.overlay` 提醒条（非 VS Code 通知，隐藏/重启不丢、首次静默基线、30 秒自动消失）。新增监控单测并扩展宿主/浏览器验收 |
| **0.5.4** | 新增独立内置插件 `dsh-gitlab-shim@1.0.0`：生成 `glab` 包装器并实现 Forge 所需的 `auth` / `api` 子命令，不修改原始 Forge 代码、无需安装外部 `glab`；默认启用官方 `@deepseek-ai/dsh-experimental-forge-bundle`（变更请求、代码评审、工作树）；新增 **Set GitLab Token** / **Clear GitLab Token** 命令；补充 shim 单测与真实宿主集成测试 |
| **0.5.3** | 内置 `dsh-context@0.99.1`（Apache-2.0）：上下文洞察仪表盘、会话上下文视图与 `/context`，显示 Token 组成、缓存命中率、预估费用与 DeepSeek 余额；不接管压缩引擎，可与 `dsh-live-compact` 共存；共享 `zod` 更新至 4.6.6 |
| **0.5.2** | 移除 `billion-context`（旧 profile 自动清理），内置 `dsh-live-compact@1.2.2` 与 `dsh-flash-presets@0.4.4`（新增 `flash-lean-ptc-v3-5` / `flash-lean-ptc-v3-5-balance` 两个预设）；`dsh-zh-kit` 改为内置但默认停用，并记录一次性默认迁移标记 |
| **0.5.1** | 内置 `dsh-plugin-progress-narration@0.2.12`（过程播报）：输入框右侧气泡按钮、克制/标准/话多三档密度与系统提示注入；适配 DSH 0.3 主代理识别、Schemastery 定位与头部注释；新增宿主/客户端单元测试与已安装插件页 UI 断言 |
| **0.5.0** | 平台底座升级到 `@deepseek-ai/dsh@0.3.0-rc.2`（与 DSH NEXT 2.0.28-next 相同）；随附插件升级到面向 0.3.0-rc.2 的最新兼容版本；移除 0.3 已不兼容的旧目录选择器 overlay 固定规则，改用平台补丁在嵌入式运行时选择 browse；11 个平台补丁重新移植；做 0.3 客户端/会话/React 19 适配 |
| **0.4.13** | 默认启用平台内置右侧栏浏览器页签（`ui-sidebar-browser`，通过 `--patch` 覆盖层设置 `disabled: false`） |
| **0.4.12** | better-sidebar 的 HTML 标签页新增「页面批注」入口（向插件扩展提供 cwd 与绝对路径）；dsh-annotate 可读取当前侧边栏 HTML、扫描嵌套静态页面并修复 Windows `file://` 路径，优先打开当前侧边栏页面而不是自动跳到无关的本地服务 |
| **0.4.11** | 扩展列表图标与活动栏图标统一为 DSH 官方鲸鱼图标（取自所含 `@deepseek-ai/dsh-web-frontend@0.2.2-rc.2` 的 `icon-512.png` 与 `favicon.svg`，MIT；活动栏 `media/dsh.svg` 改为 `currentColor` 单色版）；无功能变更 |
| **0.4.10** | 崩溃恢复增强：随附插件目标摘要自愈与 `Recover Bundled Plugins`、恢复视图按钮、代理端口块避让、启动 token/Cookie 与代理 `/` 健康探测、运行期 401/5xx 探测、25s 界面未就绪检测与跳过插件提示；新增 `dsh.recover` / `dsh.restoreHealthyConfig` 命令 |
| **0.4.9** | 内置 `dsh-annotate@0.1.15` 与 8 个固定预览端口（`DSH_ANNOTATE_PREVIEW_PORTS`）；新增健康配置快照（6 个配置/状态文件、最多 5 份、SHA-256）与启动失败恢复视图；`BUNDLED_PLUGINS` 同步与测试 |
| **0.4.8** | 移除 `@canglongcl/dsh-web-review`（网页预览白屏）并退役 `dsh-undo-savepoint`；清理旧 profile 中对应 bundle / 目录 |
| **0.4.7** | 随附插件成为真正的可管理插件：平台插件管理器宿主 + 客户端补丁，支持包级启停与卸载，状态记录到 `.dsh-vscode-baked.json`；`Restore Bundled Plugins`；`dsh-rewind-plugin` 缺失 `assets/icon.svg` 的元信息错误修复 |
| **0.4.6** | 仅客户端 UI 补丁，让随附插件在「已安装插件」中只读可见（0.4.7 已被可交互版本取代） |
| **0.4.5** | 移除内置预设 `router-standard` / `router-spec` / `ppt-master` 与 `dsh-ppt-master`；旧 profile 自动清理；本扩展不再内置自定义预设 |
| **0.4.3** | `billion-context` 取代 `dsh-live-compact` 作为上下文压缩引擎 |
| **0.4.2** | 修复 SSH 插件缺少 `safer-buffer` 导致静默跳过 |
| **0.4.1** | 修复 VS Code Electron 运行时下 `dsh-app-boot` 的 `node-addon-require-builtin` 启动失败 |
| **0.4.0** | 平台升级到 `@deepseek-ai/dsh@0.2.2-rc.2`；预设机制、插件兼容性、会话格式与平台补丁整体适配 |

## 致谢

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) — 上游网页宿主
- [linxin666/dsh-web](https://github.com/zhu1090093659/dsh-web) — SSH 插件与插件生态
- [dsh-annotate](https://github.com/alaliqing/dsh-annotate) — 元素批注插件
- [jevonhou/dsh-progress-narration](https://github.com/jevonhou/dsh-progress-narration) — 过程播报插件
- [Tranquillitatis-Lab/dsh-live-compact](https://github.com/Tranquillitatis-Lab/dsh-live-compact) — 上下文压缩引擎
- [LarryE135/dsh-flash-presets](https://github.com/LarryE135/dsh-flash-presets) — Flash 精简预设
- [bowenliang123/dsh-context](https://github.com/bowenliang123/dsh-context) — 上下文洞察与用量分析插件
- 以及其他随附插件作者

## 许可证

[MIT](LICENSE)

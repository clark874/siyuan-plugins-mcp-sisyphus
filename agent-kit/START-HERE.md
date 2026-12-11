# 思源 Agent 接入入口

本包只把一个唯一外部 MCP 注册给 Agent：

```text
Sisyphus MCP：http://127.0.0.1:36806/mcp
```

思源内核还提供 `http://127.0.0.1:6806/mcp`。它是随思源安装的官方 MCP 总线，由 Sisyphus 的 `extension` 按需桥接；不要把它作为第二个思源 MCP 并列注册到外部客户端。

## 只安装工作流 Skill

支持 Agent Skills 规范的客户端只安装一个公开技能 `siyuan`。场景流程通过入口下的普通参考文档及 MCP 内部资源按需读取，不另行安装为技能：

```bash
npx -y skills add https://github.com/clark874/siyuan-plugins-mcp-sisyphus/tree/main/skills/codex --skill siyuan -g -a codex -y
```

这条命令只安装 Skill，不会注册 `36806/mcp`，不会配置 Bearer token，也不会安装思源插件。首次接入仍须完成下方的 MCP 注册和本地认证；其他受支持客户端可将 `codex` 替换为对应的 Agent 标识。

## 自动安装

仅当当前 Agent 运行在本机、能够执行命令并修改其宿主客户端配置时，才执行安装。普通网页聊天不能安装本机 MCP，应直接说明宿主不具备本地工具接入能力。

1. 读取稳定通道清单：

```text
https://raw.githubusercontent.com/clark874/siyuan-plugins-mcp-sisyphus/main/release-channel.json
```
2. 使用清单中的 `agentKit.url` 下载并解压当前稳定版，不要从本文猜测或拼接版本号。
3. 阅读解压目录中的 `delivery.json`，确认其 `packageVersion` 与稳定通道一致，且唯一外部 endpoint 为 `36806/mcp`。
4. 在解压目录中按宿主执行：

```bash
# Kimi Code
SIYUAN_MCP_TOKEN='<由用户在本地提供的 token>' node scripts/install-agent-kit.mjs --client kimi

# Codex、ZCode、Devin 一次登记。可在逗号列表中加入 antigravity 或 kimi。
node scripts/install-agent-kit.mjs --client codex,zcode,devin --require-ready

# 只登记 Codex
node scripts/install-agent-kit.mjs --client codex --require-ready

# ZCode
SIYUAN_MCP_TOKEN='<由用户在本地提供的 token>' node scripts/install-agent-kit.mjs --client zcode

# Antigravity
SIYUAN_MCP_TOKEN='<由用户在本地提供的 token>' node scripts/install-agent-kit.mjs --client antigravity

# Devin Desktop 本地会话
node scripts/install-agent-kit.mjs --client devin --require-ready
```

若目标客户端已经保存了有效的 Sisyphus Bearer token，可省略环境变量，安装器会在受支持的本地客户端配置中复用它。安装器不读取思源工作区正文，不输出 token，也不删除检测到的官方 MCP 配置。

Codex 使用用户级 MCP 配置。安装器通过 Codex CLI 识别已登记的本机网关，已有入口原样复用。首次登记需要本机 Sisyphus 令牌。客户端读取配置后，新对话可直接用自然语言接续项目或查询已入库文献。

Antigravity 使用 `~/.gemini/antigravity/mcp_config.json` 的 `mcpServers.siyuan.serverUrl` 和 `headers`，技能安装到 `~/.gemini/antigravity/skills/siyuan`。已有配置文件或技能目录链接到中央目录时，安装器保留入口链接。技能本身若由中央管理器软链维护，先通过原管理器同步本版；内容相同则直接复用。`--client antigravity --dry-run` 可只做预检；`auto` 和 `all` 沿用 Kimi、ZCode 的范围。

Devin 安装器在 `~/.config/devin/mcp_config.json` 写入同名 `siyuan` 条目，用标准输入输出桥接同一个本机认证网关，避开客户端的 HTTP 代理路径。其他客户端配置与系统代理设置保持原样。令牌可由本机环境提供，也可复用同一地址的已登记令牌。安装器只登记 Devin 连接。检查命令为 `node bin/check-sisyphus.cjs --client devin --json`。检查通过后，重新加载 Devin 窗口或开启新本地会话，再调用 `system.bootstrap`。

安装器只迁移确认属于本项目的旧场景技能与旧聚合入口，完整备份保存在 `~/.agents/.sisyphus-skill-backups/`（Antigravity 使用 `~/.gemini/.sisyphus-skill-backups/`），位于技能扫描目录之外；其他用户技能保持原样。

5. 在启动 Agent 会话前执行真实 MCP 验收：

```bash
node bin/check-sisyphus.cjs --client codex --json
# 或
node bin/check-sisyphus.cjs --client zcode --json
# 或
node bin/check-sisyphus.cjs --client kimi --json
# 或
node bin/check-sisyphus.cjs --client antigravity --json
```

检查器依次执行 initialize、tools/list 和 `system.bootstrap`。如果思源未运行，先启动思源并等待检查结果为 `ready`；随后必须重启或重新加载宿主客户端。当前会话不会因为端点稍后上线而自动获得 MCP 工具。

6. 重启或重新加载宿主客户端，确认只出现一组 Sisyphus 聚合工具。
7. 首次调用：

```text
system(action="bootstrap")
```

触发项目知识化前，先在当前 Agent 进程中捕获会话标识：

```bash
node ~/.siyuan-sisyphus/bin/capture-agent-session.cjs
```

Codex、ZCode 或其他客户端若注入会话变量，结果会标记为 `environment`。只有在客户端没有注入标识、并且已经确认没有并发会话时，才可使用 `--provider zcode --infer-latest`；该结果会永久标记为 `inferred_latest_rollout`，不得改写成自动捕获。

只有满足以下条件时，才可报告接入完成：`schemaVersion=3`、`toolConfiguration.current=true`，并且返回了当前可读笔记本和能力摘要。

## 后续统一更新

首次接入与后续更新是两件事。各 Agent 只需保存一次 `36806/mcp` 和本地 Bearer token；插件升级时不要反复改写 Kimi、ZCode、Codex、Cursor、Claude 或 Hermes 的客户端配置。

在任意一份本机 Agent Kit 解压目录中执行：

```bash
# 默认只检查，不修改插件
node scripts/update-sisyphus.mjs

# 用户确认后，校验 SHA-256、备份并替换思源中的唯一插件实例
node scripts/update-sisyphus.mjs --apply
```

更新器只操作 `data/plugins/siyuan-plugins-mcp-sisyphus`，不会读取笔记正文、Bearer token 或客户端配置。完成后重启思源，各 Agent 重新连接并调用 `system(action="bootstrap")`；无需逐个重新安装 MCP。

本机通过 CLI 读取项目时，从同版接入包安装 `bin/siyuan-sisyphus-*.tgz`（例如 `npm install -g ./bin/siyuan-sisyphus-*.tgz`），再用 `siyuan-sisyphus --version` 确认实际调用到新版本。更新思源插件时，CLI 的内置读取逻辑需要一并更新。

更新先在隐藏目录完成解压、散列和清单校验，再通过一次系统调用交换完整目录，旧版直接留在 `.sisyphus-backups`；不会先删除正式目录。更新需要 Python 3：macOS 使用 `renamex_np(RENAME_SWAP)`，Linux 使用 `renameat2(RENAME_EXCHANGE)`。系统、运行环境或文件系统不支持时停止，保留正式目录，不降级为两次重命名。交换失败或结果未知时保留候选目录供核对。Windows 请由用户使用思源的插件更新界面。

目录交换消除了安装器制造的路径空窗，但多次独立读取可能跨越版本切换，不构成跨文件快照。代理不得自行重新加载或重启思源；下载回验也不应反复换装正在运行的插件。

稳定通道清单：

```text
https://raw.githubusercontent.com/clark874/siyuan-plugins-mcp-sisyphus/main/release-channel.json
```

当前稳定版发布页：

```text
https://github.com/clark874/siyuan-plugins-mcp-sisyphus/releases/latest
```

后续交给其他本地 Agent 时，优先提供本文件的常青地址；需要审计具体发布物时，再以稳定通道中的版本化地址和 SHA-256 为准：

```text
https://raw.githubusercontent.com/clark874/siyuan-plugins-mcp-sisyphus/main/agent-kit/START-HERE.md
```

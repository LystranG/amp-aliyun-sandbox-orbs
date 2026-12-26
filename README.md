# Orbs — Amp Orb Provider for Alibaba Cloud Agent Sandbox

用于 [Amp](https://ampcode.com) Orb Provider 调度阿里云 Agent Sandbox（基于 E2B 兼容协议与 `e2b` SDK）的 `dispatch.mjs` 调度脚本。

采用 **`pause` 即 `kill` + AgenticFS 持久化工作区** 的低成本架构：沙箱空闲或超时后立即销毁以消除多实例深休眠快照费用，代码与工作区文件通过 AgenticFS 挂载到 `/home/user/workspace` 实现跨实例持久化。

## 目录结构

```text
.
├── dispatch.mjs           # Amp Orb Provider 调度入口脚本
├── Dockerfile             # 基于上游 amp-orb:latest 预装常用 CLI 的自定义镜像
├── .dockerignore          # 隔离本地文件（尤其是 *.env）避免进入构建上下文
├── .github/workflows/     # 每周定时重建并推送至 GHCR 的 GitHub Actions
├── package.json           # Node.js 依赖定义（e2b）
├── package-lock.json      # 依赖锁文件
├── example.common.env     # 公共配置模板（复制为 common.env 使用）
├── example.personal.env   # personal 实例配置模板（复制为 personal.env 使用）
├── example.workspace.env  # workspace 实例配置模板（复制为 workspace.env 使用）
├── .gitignore             # 忽略 node_modules 及所有真实 *.env 密钥文件
└── README.md
```

> 真实运行所需的 `common.env`、`personal.env`、`workspace.env` 均已被 `.gitignore` 忽略，不会进入 Git 版本控制。

## 工作机制

`amp orb provider` 在处理 Orb 生命周期事件时会调用 `dispatch.mjs`，并通过环境变量传入：

- `ORB_OPERATION`：`spawn` | `pause` | `delete`
- `ORB_ID`：当前 Orb 的唯一标识
- `ORB_TOKEN`：供沙箱内 `amp orb bootstrap` 使用的引导令牌
- `AMP_URL`（可选）：自定义 Amp 服务地址

脚本执行逻辑：

1. 根据 metadata `{ orbId: ORB_ID }` 查询处于 `running` 或 `paused` 状态的已有沙箱（兼容存量已暂停实例）。
2. **`spawn`**：
   - 若沙箱已存在，则通过 `Sandbox.connect` 恢复连接（续期 1 小时）；
   - 若不存在，则基于 `E2B_TEMPLATE` 创建新沙箱，超时时间为 1 小时且超时策略为 `onTimeout: 'kill'`；
   - 若设置了 `AGENTICFS_AP_ADDR`，会自动将按 `orb-<ORB_ID>` 隔离的 AgenticFS 子目录挂载到 `/home/user/workspace`（可通过 `AGENTICFS_MOUNT_DIR` 覆盖），并附带 VPC、安全组、交换机和 RAM Role 元数据；
   - 在沙箱内以 `user` 身份后台执行 `amp orb bootstrap` 并断开前景等待。
3. **`pause`**：直接调用 `Sandbox.kill` 销毁对应沙箱，避免多实例场景下深休眠快照持续计费；工作区文件保留在 AgenticFS 中供下次 `spawn` 复用。
4. **`delete`**：先调用 `Sandbox.kill` 销毁仍在运行的沙箱以释放文件句柄；若设置了 `AGENTICFS_AP_ADDR`，再基于轻量模板 `orb-cleaner`（可通过 `E2B_CLEANUP_TEMPLATE` 覆盖）创建一个短超时（5 分钟，`onTimeout: 'kill'`）的临时清理沙箱，将 AgenticFS 接入点根目录挂载到 `/mnt/agenticfs-cleanup` 并以 `/bin/sh` 删除对应的 `orb-<ORB_ID>` 子目录，清理完成后立即销毁该临时沙箱（即使沙箱此前已因 `pause` 被销毁也会执行目录清理）。

> **注意**：
> - `/home/user/workspace` 之外的系统目录（如 `/usr/local`、`~/.cache`）会在沙箱销毁后重置，建议将常用工具链预烘焙进 `E2B_TEMPLATE`。
> - `delete` 清理子目录复用现有 VPC 和 `SANDBOX_ROLE_ARN` 配置，不依赖宿主机挂载或额外凭据；需提前在阿里云 Agent Sandbox 控制台准备名为 `orb-cleaner` 的轻量模板（使用第二代 MicroVM 运行时请启用 `installStorageClients` 预装存储客户端）。

## 安装与配置

### 1. 环境要求

- Node.js（支持 ESM `.mjs` 模块）
- `npm`
- 已安装并配置好的 `amp` CLI

### 2. 安装依赖

```bash
npm ci
```

### 3. 准备环境变量文件

从模板复制生成实际配置文件并填入真实密钥与云资源 ID：

```bash
cp example.common.env common.env
cp example.personal.env personal.env
cp example.workspace.env workspace.env
chmod 600 common.env personal.env workspace.env
```

#### `common.env` 变量说明

| 变量名 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `E2B_API_KEY` | 是 | — | 阿里云 Agent Sandbox（E2B 兼容接口）API Key |
| `E2B_API_URL` | 是 | — | Agent Sandbox API 地址 |
| `E2B_DOMAIN` | 是 | — | Agent Sandbox 域名 |
| `E2B_TEMPLATE` | 是 | — | 创建沙箱所使用的模板 ID |
| `E2B_CLEANUP_TEMPLATE` | 否 | `orb-cleaner` | `delete` 时清理 AgenticFS 目录所使用的轻量沙箱模板 ID 或别名 |
| `AGENTICFS_AP_ADDR` | 否 | — | AgenticFS 挂载点地址；留空则不挂载 AgenticFS 及 VPC/RAM 配置 |
| `AGENTICFS_MOUNT_DIR` | 否 | `/home/user/workspace` | 沙箱内 AgenticFS 挂载目录（建议保持为 Amp 默认工作区路径） |
| `AGENTICFS_USER_ID` | 否 | `1000` | AgenticFS 挂载 UID |
| `AGENTICFS_GROUP_ID` | 否 | `1000` | AgenticFS 挂载 GID |
| `SANDBOX_VPC_ID` | 条件必填 | — | 启用 AgenticFS 时的阿里云 VPC ID |
| `SANDBOX_SECURITY_GROUP_ID` | 条件必填 | — | 启用 AgenticFS 时的安全组 ID |
| `SANDBOX_VSWITCH_ID` | 条件必填 | — | 启用 AgenticFS 时的交换机 ID |
| `SANDBOX_ROLE_ARN` | 条件必填 | — | 启用 AgenticFS 时授予沙箱的 RAM Role ARN |

#### `<instance>.env` 变量说明（`personal.env` / `workspace.env`）

| 变量名 | 必填 | 说明 |
| --- | --- | --- |
| `AMP_ORB_PROVIDER_TOKEN` | 是 | 对应 Amp Orb Provider 实例的认证令牌 |

## 运行方式

### 使用 systemd 模板服务（推荐）

可配置 `/etc/systemd/system/amp-orb-provider@.service` 以同时管理 `personal`、`workspace` 等多个实例：

```ini
[Unit]
Description=Amp Orb Provider (%i)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=root
WorkingDirectory=/opt/orbs
EnvironmentFile=/opt/orbs/common.env
EnvironmentFile=/opt/orbs/%i.env
ExecStart=/root/.local/bin/amp orb provider /opt/orbs/dispatch.mjs
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

启用并启动服务：

```bash
systemctl daemon-reload
systemctl enable --now amp-orb-provider@personal amp-orb-provider@workspace
systemctl status amp-orb-provider@personal amp-orb-provider@workspace
```

### 手动前台运行

```bash
set -a
source ./common.env
source ./personal.env
set +a
amp orb provider /opt/orbs/dispatch.mjs
```

## 自定义沙箱镜像（GHCR + 每周自动更新）

仓库内置 [`Dockerfile`](./Dockerfile) 与 [`.github/workflows/build-image.yml`](./.github/workflows/build-image.yml)，基于上游 `us-central1-docker.pkg.dev/amp-prod-0/amp-orb/amp-orb:latest` 构建并推送至：

```text
ghcr.io/lystrang/amp-aliyun-sandbox-orbs:latest
```

- **触发时机**：每周一 UTC 03:00（北京时间 11:00）定时无缓存重建、手动 `workflow_dispatch`，以及 `main` 分支修改 `Dockerfile` 或 workflow 时自动构建。
- **增量预装（未重复安装上游已有工具）**：
  - 上游镜像已内置：`amp`、`docker`（Docker Engine）、`git`、`git-lfs`、`gh`、`glab`、`curl`、`wget`、`jq`、`rg`、`fzf`、`uv`、`python3`、`node`、`npm`、`pnpm`、`yarn`、`bun`、`tmux`、`vim`、`make`、`gcc`/`g++`、`unzip`、`lsof`、`dig`、`nix`。
  - 本镜像新增预装：`docker-compose-plugin`、`docker-buildx-plugin`、`just`、`shellcheck`、`fd`（`fd-find`）、`tree`、`sqlite3`、`delta`（`git-delta`）、`pre-commit`、`yq`（v4）、`hadolint`、`hurl`、`ast-grep`、`zip`、`ping`，并预创建 `user:user` 属主的 `/home/user/workspace`。
- **阿里云模板接入**：首次推送后确认 GitHub Packages 中该镜像可见性为 **Public**，然后在阿里云 Agent Sandbox 模板编辑页将「镜像地址」替换为 `ghcr.io/lystrang/amp-aliyun-sandbox-orbs:latest` 即可。

## 安全注意事项

- 切勿使用 `git add -f` 将真实 `.env` 文件加入仓库。
- 提交前建议执行 `git status` 和 `git diff --cached` 确认未包含任何真实 API Key、Token 或账号资源 ID。

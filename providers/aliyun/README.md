# Alibaba Cloud Agent Sandbox Provider

基于阿里云 Agent Sandbox（E2B 兼容协议与 `e2b` SDK）的 Amp Orb Provider 调度脚本。

采用 **`pause` 即 `kill` + AgenticFS 持久化工作区 + `orb-cleaner` 销毁清理** 的低成本架构：沙箱空闲或超时后立即销毁以消除多实例深休眠快照费用，代码与工作区文件通过 AgenticFS 挂载到 `/home/user/workspace` 实现跨实例持久化。

## 工作机制

1. 根据 metadata `{ orbId: ORB_ID }` 查询处于 `running` 或 `paused` 状态的已有沙箱。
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

先在仓库根目录安装依赖：

```bash
npm ci
```

然后准备环境变量文件：

```bash
cd providers/aliyun
cp example.common.env common.env
cp example.personal.env personal.env
cp example.workspace.env workspace.env
chmod 600 common.env personal.env workspace.env
```

### `common.env` 变量说明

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

### `<instance>.env` 变量说明

| 变量名 | 必填 | 说明 |
| --- | --- | --- |
| `AMP_ORB_PROVIDER_TOKEN` | 是 | 对应 Amp Orb Provider 实例的认证令牌 |

### systemd 服务示例

```ini
[Unit]
Description=Amp Orb Provider - Aliyun (%i)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=root
WorkingDirectory=/opt/orbs
EnvironmentFile=/opt/orbs/providers/aliyun/common.env
EnvironmentFile=/opt/orbs/providers/aliyun/%i.env
ExecStart=/root/.local/bin/amp orb provider /opt/orbs/providers/aliyun/dispatch.mjs
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

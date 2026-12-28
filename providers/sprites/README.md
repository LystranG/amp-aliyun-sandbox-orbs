# Fly.io Sprites 2.0 Provider

基于 **Fly.io Sprites 2.0 API（`2026-12-01`）** 的无状态 Amp Orb Provider 调度脚本（零额外 npm 依赖，纯 Node.js 原生 `fetch`）。

与 Fly.io 官方实验仓库 [`superfly/amp-orbs-on-sprites`](https://github.com/superfly/amp-orbs-on-sprites) 相比，本实现借鉴了其 **Sprites 2 Service 管理 `amp orb bootstrap`**、**优先执行 `~/.amp/bin/amp` 避免自更新死循环** 和 **暂停前清空 `ORB_TOKEN`** 的实践，并在此基础上补充了：

- **自定义 OCI 镜像支持**（直接复用 `ORB_IMAGE` 或本仓库推送至 GHCR 的自定义 `amp-orb` 镜像，免去每个新 Sprite 重复下载 150MB Amp 二进制）；
- **Amp Project Snapshots（`ORB_SNAPSHOT_ID`）联动**：通过 Sprites 2.0 的 Checkpoint + Fork 实现跨线程秒级复用已跑完 `.agents/setup` 的项目环境，并自动清理过期快照 Sprite；
- **无状态调度**：不依赖本地 `.state/` 目录，按确定的命名规则直接定位 Sprite 与快照。

## 工作机制

1. **`spawn`**：
   - 若对应 Sprite 已存在，则在非 `running` 时先调用 `POST /v1/sprites/{name}/start` 唤醒（完整保留整块根盘、`guest-id`、系统依赖与未推送提交）；
   - 若不存在且传入了 `ORB_SNAPSHOT_ID`，优先从对应的快照 Sprite（`<prefix>snap-<id>` 的 `base` checkpoint）执行 **Fork**（失败时自动回退至基础镜像创建）；
   - 新建 Sprite 时设置 `auto_idle: false`（由 Amp 控制休眠时机，避免后台连接的 `amp orb bootstrap` 在 30 秒默认空闲后被误休眠）；
   - 通过 `PUT /v1/sprites/{name}/services/amp-orb-bootstrap` 以托管服务方式启动 `amp orb bootstrap`。
2. **`pause`**：
   - 先将 `amp-orb-bootstrap` 服务设为 `desired_state: stopped` 并清空 `env`（确保 `ORB_TOKEN` 不残留在休眠盘或快照中）；
   - 若传入了 `ORB_SNAPSHOT_ID`，为当前 Sprite 打 checkpoint 并 Fork 成独立的快照 Sprite（打上 `base` checkpoint 供后续新线程 Fork），同时按 `SPRITES_SNAPSHOT_TTL_HOURS` 自动清理过期快照；
   - 调用 `POST /v1/sprites/{name}/stop` 进入休眠（默认 `warm` 约 1 秒热唤醒，空闲后平台自动转入 `$0.02/GiB-月` 冷存储）。
3. **`delete`**：直接调用 `DELETE /v1/sprites/{name}` 销毁 Sprite 及其持久根盘。

## 前置要求

- Fly.io 账号已绑定付款方式且目标组织已开启 **Sprites 2**（Free 套餐限 3 个 Sprite 总量，日常多开建议 Developer 套餐）；
- 在 Fly.io Dashboard（`fly.io/dashboard/<ORG>/sprites/tokens`）创建 Sprites 2 Token（`fm2_...`）；
- Node.js 22+（支持原生 `fetch` 和 `AbortSignal.any`）。

## 配置与运行

```bash
cd providers/sprites
cp example.common.env common.env
cp example.personal.env personal.env
cp example.workspace.env workspace.env
chmod 600 common.env personal.env workspace.env
```

### `common.env` 变量说明

| 变量名 | 必填 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `SPRITES_TOKEN` | 是 | — | Fly.io Sprites 2 组织 Token（`fm2_...`） |
| `SPRITES_IMAGE` | 否 | 跟随 `ORB_IMAGE` | 调度脚本将 `:latest` 解析为 SHA-256 摘要，其他标签和摘要原样传给 Sprites |
| `SPRITES_IMAGE_AUTH` | 否 | — | 私有镜像的 `base64(user:token)`。解析私有 `:latest` 时需显式设置 `SPRITES_IMAGE`，认证地址须与仓库同源（Docker Hub 另支持 `auth.docker.io`） |
| `SPRITES_INIT` | 否 | `auto` | 示例配置显式使用 `systemd`，由它为 Amp Desktop 挂载 `/dev/shm`。镜像未安装 systemd 时请改用 `auto` 或 `none` |
| `SPRITES_MAX_CPUS` | 否 | `8`（平台默认） | vCPU 上限（1–16，按实际消耗计费） |
| `SPRITES_MAX_RAM_GB` | 否 | `8`（平台默认） | 内存上限 GiB（≤16 GiB 按实际占用计费，最大 32） |
| `SPRITES_MAX_DISK_GB` | 否 | `100`（平台默认） | 持久根盘上限 GiB（最大 1024，按实际写入块计费） |
| `SPRITES_PAUSE_MODE` | 否 | `warm` | `pause` 停机模式：`warm`（默认，约 1 秒唤醒，随后自动转冷存储）、`cold`（立即冷停）或 `suspend`（保留内存镜像，冷存储会包含内存镜像体积） |
| `SPRITES_SNAPSHOT_TTL_HOURS` | 否 | `96` | 自动清理早于该小时数的项目快照 Sprite（Amp 单份快照最长复用 72 小时）；设为 `0` 关闭自动清理 |

使用已有配置时，在 `common.env` 中设置 `SPRITES_INIT=systemd` 即可，无需更换镜像。需要 Docker 时，Agent 在 Sprite 内执行 `sudo systemctl start docker`，无需设置开机自启。

要跟随本仓库发布的镜像，确认新地址可拉取后再设置 `SPRITES_IMAGE=ghcr.io/lystrang/amp-orbs-dispatch:latest`。未设置时仍使用 Amp 提供的 `ORB_IMAGE`。

修改后重启调度机上的 Provider 服务。新配置只用于从镜像创建的 Sprite；唤醒已有实例或从旧快照 Fork 不会切换 init 或升级系统盘。每次解析 `:latest` 时，调度机都要能访问 GHCR；如果无法取得有效摘要，创建会失败。

### `<instance>.env` 变量说明

| 变量名 | 必填 | 说明 |
| --- | --- | --- |
| `AMP_ORB_PROVIDER_TOKEN` | 是 | 对应 Amp Orb Provider 实例的认证令牌 |
| `SPRITES_NAME_PREFIX` | 否 | Sprite 名称前缀（如 `personal` / `ws`），用于在同一个 Fly 组织下隔离多个 Provider 实例 |

### systemd 服务示例

```ini
[Unit]
Description=Amp Orb Provider - Sprites (%i)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=root
WorkingDirectory=/opt/orbs
EnvironmentFile=/opt/orbs/providers/sprites/common.env
EnvironmentFile=/opt/orbs/providers/sprites/%i.env
ExecStart=/root/.local/bin/amp orb provider /opt/orbs/providers/sprites/dispatch.mjs
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

> **提示**：Sprites 2 的 Fork 链最大深度为 8；若连续增量刷新超过限制或快照已被清理，`spawn` 会自动回退到基础镜像启动并重新运行 `.agents/setup`，不会阻断线程创建。

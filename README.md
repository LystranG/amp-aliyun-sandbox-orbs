# Amp Self-Hosted Orb Providers

用于 [Amp](https://ampcode.com) Self-Hosted Orb Provider 的多后端调度仓库，目前已按云平台隔离为两个独立 Provider，并共享同一套自定义 `amp-orb` 镜像构建流程：

| Provider | 入口脚本 | 持久化与休眠机制 | Amp 项目快照 (`ORB_SNAPSHOT_ID`) | 适用场景 |
| --- | --- | --- | --- | --- |
| **阿里云 Agent Sandbox** | [`providers/aliyun/dispatch.mjs`](./providers/aliyun/dispatch.mjs) | `pause` 即 `kill` + AgenticFS 持久化 `/home/user/workspace` + `orb-cleaner` 清理 | 暂不支持（动态挂载冲突） | 需国内/指定地域、人民币结算或访问阿里云 VPC 内网 |
| **Fly.io Sprites 2.0** | [`providers/sprites/dispatch.mjs`](./providers/sprites/dispatch.mjs) | 原生整盘持久 + `$0.02/GiB-月` 冷存储休眠（零第三方依赖） | **原生支持**（Checkpoint + Fork + 自动过期清理） | 公网/GitHub 开发、追求极简运维与跨线程快照秒开 |

详细安装、环境变量与 systemd 配置请分别查阅：

- [阿里云 Agent Sandbox 使用说明](./providers/aliyun/README.md)
- [Fly.io Sprites 2.0 使用说明](./providers/sprites/README.md)

## 目录结构

```text
.
├── providers/
│   ├── aliyun/                    # 阿里云 Agent Sandbox (E2B + AgenticFS)
│   │   ├── dispatch.mjs
│   │   ├── dispatch.test.mjs
│   │   ├── example.*.env
│   │   └── README.md
│   └── sprites/                   # Fly.io Sprites 2.0 (原生 REST API)
│       ├── dispatch.mjs
│       ├── dispatch.test.mjs
│       ├── example.*.env
│       └── README.md
├── Dockerfile                     # 基于上游 amp-orb:latest 预装常用 CLI 的自定义镜像
├── .github/workflows/             # 每周定时重建并推送至 GHCR 的 GitHub Actions
├── package.json                   # Node.js 依赖（e2b）与统一测试脚本
├── .dockerignore
├── .gitignore                     # 忽略 node_modules 及所有真实 *.env 密钥文件
└── README.md
```

> 真实运行所需的 `common.env`、`personal.env`、`workspace.env` 均已被 `.gitignore` 忽略，不会进入 Git 版本控制。

## 运行测试

```bash
npm ci
npm test
```

## 自定义沙箱镜像（GHCR + 每周自动更新）

仓库内置 [`Dockerfile`](./Dockerfile) 与 [`.github/workflows/build-image.yml`](./.github/workflows/build-image.yml)，基于上游 `us-central1-docker.pkg.dev/amp-prod-0/amp-orb/amp-orb:latest` 构建并推送至：

```text
ghcr.io/lystrang/amp-orbs-dispatch:latest
ghcr.io/lystrang/amp-orbs-dispatch:<YYYYMMDD>
ghcr.io/lystrang/amp-orbs-dispatch:sha-<commit>
```

- **触发时机**：每周一 UTC 03:00（北京时间 11:00）定时无缓存重建、手动 `workflow_dispatch`，以及 `main` 分支修改 `Dockerfile` 或 workflow 时自动构建。
- **增量预装（未重复安装上游已有工具）**：
  - 上游镜像已内置：`amp`、`docker`（Docker Engine）、`git`、`git-lfs`、`gh`、`glab`、`curl`、`wget`、`jq`、`rg`、`fzf`、`uv`、`python3`、`node`、`npm`、`pnpm`、`yarn`、`bun`、`tmux`、`vim`、`make`、`gcc`/`g++`、`unzip`、`lsof`、`dig`、`nix`。
  - 本镜像新增预装：`docker-compose-plugin`、`docker-buildx-plugin`、`just`、`shellcheck`、`fd`（`fd-find`）、`tree`、`sqlite3`、`delta`（`git-delta`）、`pre-commit`、`yq`（v4）、`hadolint`、`hurl`、`ast-grep`、`zip`、`ping`，并预创建 `user:user` 属主的 `/home/user/workspace`。
- **各平台接入**：
  - **阿里云 Agent Sandbox**：确认 GitHub Packages 镜像可见性为 Public，在模板编辑页填入 `ghcr.io/lystrang/amp-aliyun-sandbox-orbs:latest`。
  - **Fly.io Sprites 2.0**：在 [Provider 配置](./providers/sprites/README.md) 中设置 `SPRITES_INIT=systemd`，由 systemd 为 Amp Desktop 挂载 `/dev/shm`。Docker 由 Agent 按需启动。仓库改名后，请确认新镜像已发布且可拉取，再将 `SPRITES_IMAGE` 切换到 `ghcr.io/lystrang/amp-orbs-dispatch:latest`。调度脚本仅在从镜像新建 Sprite 时解析摘要，唤醒和快照恢复沿用原有系统盘。

### 项目工具与文档处理

CI 每次构建都从官方安装器获取最新稳定版 `mise`。本地复用 Docker 缓存时，可加 `--build-arg MISE_CACHE_BUST="$(date +%s)"` 刷新安装层。在可信项目目录运行 `mise install`，再用 `mise exec -- <命令>` 使用项目指定的版本。镜像不自动信任项目配置，也不替换上游的默认运行时。

镜像只带安装脚本。Amp 个人技能仓库中的 [Anthropic 文档技能](https://github.com/anthropics/skills/tree/main/skills) 在首次处理对应格式时调用 `orb-install-office docx`、`pdf`、`pptx` 或 `xlsx`。首次安装需要联网和免密 sudo，失败后可重试。同一系统盘上已安装的格式可以离线复用。已有 Orb 和旧快照不会随镜像更新。

PDF 安装 Poppler、qpdf 和中英文 OCR，不安装 LibreOffice。DOCX、PPTX、XLSX 分别安装无界面的 Writer、Impress、Calc，只有 DOCX 需要 Pandoc。各格式共享字体和 `/opt/office` 下的库。手动运行文档脚本时，在当前 shell 执行 `export PATH="/opt/office/bin:/usr/local/bin:$PATH" NODE_PATH=/opt/office/lib/node_modules`，无需修改项目依赖。

## 安全注意事项

- 切勿使用 `git add -f` 将真实 `.env` 文件加入仓库。
- 提交前建议执行 `git status` 和 `git diff --cached` 确认未包含任何真实 API Key、Token 或账号资源 ID。

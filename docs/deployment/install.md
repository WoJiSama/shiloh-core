# 安装与回滚已签名的 Hub 发布包

[English](install.en.md) · [项目首页](../../README.md)

使用 Node.js 24 或更新版本，并从受信任的项目版本取得安装器。Unix 和 Git Bash 使用 `bash install.sh`。Windows PowerShell 5.1 使用 `powershell -File .\install.ps1`，PowerShell 7 使用 `pwsh -File ./install.ps1`。两种启动脚本支持相同参数。

## 离线安装

准备发布者提供的归档、两份配套校验文件和预填充的 npm 缓存。通过独立的可信来源取得发布者的 Ed25519 公钥。

```sh
bash install.sh --prefix ./shiloh-install --offline-package ./shiloh-release.tar.gz \
  --public-key ./shiloh-release.pub --npm-cache ./offline-npm-cache --dry-run
```

核对后移除 `--dry-run`。缓存需包含目标系统所需的全部已锁定运行依赖。只验证和部署制品时，用 `--artifact-only` 取代 `--npm-cache`，并在启动 Hub 前补齐运行依赖。

## HTTPS 镜像

```sh
bash install.sh --prefix ./shiloh-install --mirror https://releases.example.org/shiloh \
  --version v2.0.0 --public-key ./shiloh-release.pub --dry-run
```

移除 `--dry-run` 后，安装器从镜像获取 `版本/shiloh-release.tar.gz` 和配套校验文件。下载禁止重定向。可用 `--npm-registry HTTPS_URL` 指定 npm 镜像，也可用 `--npm-cache PATH` 在下载完成后离线安装依赖。

## 发布包格式

- 使用 gzip 压缩 USTAR 归档。从 `npm run release:pack` 生成的目录打包其内容，根目录应包含 `release-manifest.json`。
- `shiloh-release.tar.gz.sha256` 存放小写 SHA-256 摘要，可附带文件名。
- `shiloh-release.tar.gz.sha256.sig` 存放对校验文件原始字节做 Ed25519 签名得到的 Base64 文本。可用 `--checksum FILE` 和 `--signature FILE` 覆盖默认配套文件路径。

安装器校验签名、归档 SHA-256 和发布内容清单，再切换活动版本。预览只解析参数并显示计划路径，不下载文件、不读取密钥或创建目录。

## 启动与回滚

将配置库和数据保存在发布目录之外的固定私密位置。升级或回滚前停止 Hub。

```sh
release="$(bash install.sh --prefix ./shiloh-install --current)"
node "$release/scripts/start-agent.mjs" --config /absolute/path/to/hub/agent-config.sqlite --check
node "$release/scripts/start-agent.mjs" --config /absolute/path/to/hub/agent-config.sqlite
```

首次安装时先对同一配置路径运行 `--init-standard`，检查并启动后，从回环控制台创建主人账号。

升级先在同一安装目录内准备新版本，验证及依赖安装通过后再切换。升级失败时原活动版本仍可使用。以下命令切回上一个成功版本。

```sh
bash install.sh --prefix ./shiloh-install --rollback
```

运行时回滚保留 SQLite 数据。升级前备份配置库和状态数据，需要恢复到旧数据库结构时使用项目的恢复流程。[恢复与部署说明](../delivery/STANDARD.md)

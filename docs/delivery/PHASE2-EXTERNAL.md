# 外部环境验收清单

下列三组状态均为 `PENDING_EXTERNAL_ENV`。请在独立测试环境检出交付提交，使用测试账号和空目录。不要在 Windows 开发仓的桌面依赖联接上安装包。记录提交、系统、工具版本、退出码和去敏后的结果。验收附件中排除票据、凭据、命令输出正文及个人会话。

## Docker 与 Compose

本机已检查 Dockerfile、Compose YAML 和一次性初始化逻辑。实测需要 Docker Engine、Compose v2 与 BuildKit。使用新的 Compose 项目及空卷，避免连接已有 Hub。

```sh
export COMPOSE_PROJECT_NAME=shiloh-p2-acceptance
docker compose config --quiet
docker compose build
docker compose run --rm --no-deps hub create-setup-ticket
docker compose up -d --wait
docker compose ps
docker compose exec hub id
curl --fail http://127.0.0.1:8787/api/auth/state
```

1. 私人终端按 [容器指南](../deployment/container.md) 查看票据。在回环页面建号，检查失效、并发建号单赢家和已建号拒绝重建。票据不得出现在 URL 或日志中。
2. 确认仅一个非特权 Hub，根文件系统只读，状态卷可写，没有 Docker socket、宿主机目录和外部 Redis 依赖。设备清单中的本机节点仅代表容器。
3. 执行 `docker compose restart hub` 和 `docker compose up -d --wait`，复查登录和任务。验证持久状态与 WAL 恢复。按容器指南用独立信任的发行清单摘要再走一遍预构建制品路径。
4. 执行 `docker compose down`，保留验收卷。不要对真实环境运行。

## 三端桌面

工作流为 [desktop-release.yml](../../.github/workflows/desktop-release.yml)。使用独立的 Node 24、Rust stable 和对应系统 WebView/打包依赖。Linux 软件包列表以工作流为准。首次由四个构建任务生成并上传候选 Cargo.lock。比较候选文件，审查依赖来源，在后续受审提交跟踪统一的锁文件并重新运行矩阵。CI 不会向仓库自动写入。

从仓库根目录进入桌面工程，首次缺少锁文件时单独运行 `cargo generate-lockfile --manifest-path src-tauri/Cargo.toml`。

```sh
cd clients/desktop-tauri
npm ci --prefix ui
npm run --prefix ui typecheck
npm test --prefix ui
npm run --prefix ui build
node --test ../../tests/r5Signing.test.js
node ../../scripts/generate-device-protocol.mjs --check
cargo test --locked --manifest-path src-tauri/Cargo.toml
cargo build --release --locked --manifest-path src-tauri/Cargo.toml
```

| 运行环境 | 目标 | 在桌面目录运行 |
| --- | --- | --- |
| windows-2022 | windows-x86_64 | `npm exec --yes --package=@tauri-apps/cli@2.8.4 -- tauri build --bundles nsis` |
| macos-15 | macos-aarch64 | `npm exec --yes --package=@tauri-apps/cli@2.8.4 -- tauri build --bundles dmg` |
| macos-15-intel | macos-x86_64 | `npm exec --yes --package=@tauri-apps/cli@2.8.4 -- tauri build --bundles dmg` |
| ubuntu-22.04 | linux-x86_64 | `npm exec --yes --package=@tauri-apps/cli@2.8.4 -- tauri build --bundles deb` |

执行 `git diff --exit-code -- src-tauri/Cargo.lock`，检查 `src-tauri/target/release/bundle/`。分别验收安装与卸载、启动、托盘和状态灯、两种语言、默认权限、配对与撤销、断网重连和本地凭据隔离。签名发布仅允许在受保护 main 和受保护发布环境进行，须先有已审查的锁文件。[签名和离线核验](DESKTOP-RELEASE.md) 给出 Windows 时间戳与各端清单验签步骤。macOS 公证另验。

## 官方订阅 CLI

1. 只在隔离设备登录测试账号，执行 `codex --version`、`codex login status`、`codex exec --help` 和 `codex exec resume --help`，对照 [设备执行器](../../clients/desktop-tauri/src-tauri/src/jobs.rs) 验证固定参数与 JSON 事件兼容。若当前版本不支持参数，记录失败并保留能力限制。
2. 按 [桌面接入](DESKTOP.md) 配对。用临时测试工作区和真实测试会话 UUID 配置本地 `devices/<deviceId>/grants.json`。填写 `workspaceId`、`profileId`、`sessionId`、`root` 和将来短时到期的毫秒 `expiresAt`。在此项显式设置 `remoteCodex` 对象，包含本机绝对 `executable` 和程序 `sha256`。Windows 可用 `Get-FileHash -Algorithm SHA256 -LiteralPath $exe`，macOS 用 `shasum -a 256 "$exe"`，Linux 用 `sha256sum "$exe"`。旧版一次性 `codex` 授权与本项分离。
3. 确认用户机保留登录态。仅为本测试的会话授予内容及模型使用权。跨机使用 HTTPS/WSS，核验一次领取、过期失效、只读执行、观看与断点续看、慢消费者缺口、追问、中断及正式回执。停止观看不应取消作业。撤销任一授权后确认不能继续获取原文，复查数据库、日志和浏览器未留存测试标记。
4. 若显式授予 `ide`，以同样格式指定本机 code 或 cursor。确认只能打开获准根目录。移除授权并重连后相关能力应消失。未宣告的原生审批能力以及其他 CLI 不得显示成已可执行。结束后撤销设备与测试授权。未经实测不能将其他厂商登录、原生审批或实际写代码列为通过。

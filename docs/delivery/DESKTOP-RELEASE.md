# 桌面端离线发布与验签

| 发布渠道 | 平台 | 安装文件 | 签名 |
| --- | --- | --- | --- |
| `stable` | Windows x86-64 | NSIS `.exe` | 应用与安装程序均使用带 RFC 3161 时间戳的 Authenticode 签名。发布清单使用 Ed25519 |
| `preview` | macOS arm64、x86-64 | `.dmg` | 发布清单使用 Ed25519。系统签名及公证单列为预览验收项 |
| `preview` | Linux x86-64 | Debian `.deb` | 发布清单使用 Ed25519 |

每个平台的发布产物由安装文件、`manifest.json` 与 `manifest.sig` 组成。清单记录发布格式、版本、渠道、平台、文件名、字节数、SHA-256、源码仓库、完整源码提交和 CI 运行编号及重试次数。签名覆盖清单的原始 UTF-8 字节。清单是紧凑 JSON，签名是未换行的标准 Base64。版本格式为三段非负整数，各段最多九位且无前导零。

## CI 打包

PR 打包矩阵执行桌面 UI 构建与测试、Node 签名测试、Cargo 测试和 release 构建，以及 Tauri 原生安装包打包。签名矩阵从同一份源码检出重新构建，要求从启用保护规则的 `main` 手动启动并明确启用签名。配置仅限受保护分支且要求审核的 `desktop-stable`、`desktop-preview` 环境，两环境使用独立的 Ed25519 密钥。

- 两个环境均配置变量 `SHILOH_RELEASE_PUBLIC_KEY`，值为 32 字节原始公钥的标准 Base64。公钥和源码仓库名在构建时固化到应用中。通过受信渠道单独分发公钥。
- 两个环境均将配对的 Ed25519 PKCS#8 PEM 私钥保存为 `SHILOH_RELEASE_PRIVATE_KEY`。仅生成清单的步骤读取该密钥。
- Windows 稳定版还需配置 `WINDOWS_SIGNING_PFX_BASE64`、`WINDOWS_SIGNING_PFX_PASSWORD` 和 `WINDOWS_TIMESTAMP_URL`。工作流要求平台信任的代码签名证书及可访问的 RFC 3161 服务。只有在校验应用及 NSIS 安装程序的签名、证书指纹和时间戳之后，才生成发布清单。
- 发布前同步更新 Cargo 和 Tauri 配置版本。输入实际上一发行版的版本号，并核对运行提交。GitHub Actions 上传每个平台的独立归档，归档名含提交、运行号与重试次数。分发时保留经过审核的归档及下载渠道，已分发版本以原归档为准。
- 生成命令要求源码检出干净、HEAD 匹配待签提交、输出目录尚未存在。若生成中断，检查残留目录并使用新的输出路径。发布流程需要长期存档时，将归档保存至具备写入保护的外部分发库。

## 离线核验

使用已独立取得的发布公钥、受信源码仓库及预期源码提交。下例假定上一安装版本为 `0.1.0`。

```bash
export SHILOH_RELEASE_PUBLIC_KEY='<trusted raw Ed25519 public key, base64>'
node scripts/desktop-release.mjs verify --directory ./signed-desktop \
  --channel stable --platform windows-x86_64 --source '<owner/repo>' \
  --commit '<expected full commit sha>' --current-version 0.1.0
```

桌面程序也提供本地 `--verify-update-stdin <artifact-path> <channel>`，标准输入接收 `{"manifest":"<manifest.json 内容>","signature":"<manifest.sig 内容>"}`。应用核对内置公钥、源码仓库、当前平台、渠道、安装文件与严格递增的版本。成功时返回发布版本，由操作者使用已验签的文件执行平台安装流程。使用有明确权限控制的下载目录，验签后保持文件内容不变。Linux 和 macOS 预览包还应在相应平台上完成安装及卸载验证。

JS 验签测试可通过 `node --test tests/r5Signing.test.js` 本地运行。正式 Windows 签名需配置证书并执行 CI，macOS 与 Linux 安装包也需在对应目标上验证。当前工作区缺少 Rust 工具链与正式签名材料，Cargo 验签测试和原生安装包验收尚待执行。

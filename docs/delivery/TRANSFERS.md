# 本机互传

在控制台「设备与任务」选择「查看文件」或「查看剪贴栏」。只有主动打开面板才读取数据，收起后清空视图。所有者可上传、校验下载和删除，浏览器端使用 Web Crypto 做 SHA-256 检查。设备管家文本同步见 [剪贴板](CLIPBOARD.md)。

## 存储

| 目录 | 内容 | 恢复策略 |
| --- | --- | --- |
| 核心数据库与配置 | 授权、审批、租约、回执、密钥恢复材料 | 一致性备份，恢复失效旧租约 |
| 核心库内的执行证据 | 脱敏 Artifact | 仅带 include 策略且有效的证据进入备份 |
| `ephemeral-v2/objects` | 随机对象 ID 对应的 .body 与 .meta | 主人删除或 7 天到期即清理，排除核心备份 |
| `ephemeral-v2/clipboard` | 独立 SQLite，正文与来源 | 排除核心备份，7 天转无正文墓碑，墓碑再保留 7 天 |
| 临时分片、缓存和缩略图 | .part、.pending、.thumbnail、.cache | 不备份，启动清理未发布对象，随对象删除 |

目录位于 Hub 数据根目录内，通过白名单控制核心备份。运行身份须独占该目录，单 Hub 进程负责预留和清理。上传单文件上限 50 MiB，正文总量 500 MiB，最多 4096 个对象、4 个并发上传预留，至少保留 100 MiB 可用空间。实际写入前复查余量。元数据和文件系统开销不计入正文限额。未部署外部对象存储，替换实现时须提供 LocalObjectStore 的全部约束。接收的内容可能不可信，禁止自动打开或执行。

## 已批准的设备

访问自己的已核实 Hub，非回环必须使用 HTTPS。每次请求都需携带设备的 Authorization Bearer 及 `x-shiloh-device`，不要在 URL 或日志中写入凭据。预授权 HostAgent 没有这项权限。每分钟每设备 180 次请求。浏览器端同源入口另外使用 `/api/transfers` 与当前控制台认证。

| 请求 | 用途 |
| --- | --- |
| `GET /device/v2/files` | 读取当前主人的共享对象元数据 |
| `POST /device/v2/files/ticket` | 申请上传时传 operation=upload、name、size、sha256。下载或删除时传 operation=download 或 delete 和 objectId |
| `PUT /device/v2/files/{objectId}` | 发送原始字节、Content-Length、application/octet-stream 和 x-shiloh-ticket，Hub 核对字节数及摘要 |
| `GET /device/v2/files/{objectId}` | 携带单次下载票，获取强制附件响应 |
| `DELETE /device/v2/files/{objectId}` | 携带单次删除票，移除正文、缓存、缩略图和索引 |
| `POST /device/v2/clipboard` | pull 使用游标，publish 使用 UUID、来源应用、文本、manual 或 auto，delete 用条目 ID，setAuto 仅作用于发起设备 |

票据在 60 秒内领取，领取后再次使用无效。Web 端凭据和设备凭据无法混用。上传中断需申请新票。下载后应独立核对清单中的 SHA-256。设备版原生轻文件访问采用上述 HTTP 接口，图形化文件操作在控制台。剪贴板最多 64 KiB 文本，默认手动。一个主人最多 512 个记录和墓碑，活动内容限 4 MiB，防重放摘要上限 131072 个，超限返回 429。过滤器无法保证识别全部秘密。

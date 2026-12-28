# 使用 Docker 部署单 Hub

在本机编译并启动标准 Hub。

```sh
docker compose build
docker compose run --rm --no-deps hub create-setup-ticket
docker compose up -d
docker compose exec hub cat /var/lib/shiloh/setup-ticket.json
```

在私人终端中查看票据。打开 `http://127.0.0.1:8787`，在初始化表单中输入票据及新管理员凭据。票据有效期为 30 分钟，首次成功建号后即失效。完成设置后清理私有票据文件。尚未建号且票据已过期时，运行 `docker compose run --rm --no-deps hub create-setup-ticket --replace` 后重启 Hub。

Compose 服务以 UID 1000 运行，根文件系统只读，状态卷可写。SQLite 使用状态卷存放 WAL。宿主端口绑定回环地址，可通过 `SHILOH_PORT` 调整宿主端口。

## 使用已验证制品构建

先准备 `npm run release:pack` 生成的制品目录，并从经过验证的发布流程取得 `release-manifest.json` 的 SHA-256 摘要。以命名构建上下文传入该目录。

```sh
docker buildx build --load --tag shiloh-hub:verified \
  --build-arg BUILD_PATH=verified \
  --build-context release=/absolute/path/to/extracted-release \
  --build-arg SHILOH_RELEASE_MANIFEST_SHA256="$RELEASE_MANIFEST_SHA256" .
```

制品模式先核对固定清单、文件摘要和前后端构建清单，再安装锁定的运行时依赖。源码模式在独立构建阶段编译前后端。两者使用同一个运行入口。容器构建验证需在支持 BuildKit 的 Docker 环境执行。

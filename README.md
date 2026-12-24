# vela-chart

自用看盘网页：[Vela](https://github.com/LuxAlgo/Vela) + [PineTS](https://github.com/LuxAlgo/PineTS)，行情来自 Bitget 公共接口（现货与 U 本位永续）。画线按品种分开保存，布局和 Pine 脚本存 MySQL。

镜像：`ghcr.io/jasonleeqaq/vela-chart:latest`（linux/arm64）。

环境变量：`APP_PASSWORD`、`SESSION_SECRET`、`DB_HOST`、`DB_NAME`、`DB_USER`、`DB_PASSWORD`、`DB_CA_B64`（MySQL CA 证书的 base64）。

每天自动检查 Vela、PineTS、mysql2 和 Node 基础镜像的新版本；类型检查、真实行情测试和浏览器测试全部通过才发布镜像，否则保持旧版。每次发布另有日期标签，可用于回滚。

许可证：AGPL-3.0-only。与 TradingView、LuxAlgo、Bitget 无关联。

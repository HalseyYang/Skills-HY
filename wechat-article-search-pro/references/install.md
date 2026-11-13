# 安装与交付

本 WorkBuddy 渠道候选为 v1.0.2，渠道标识 `wechat-article-search-pro`。安装须以 WorkBuddy 实际公开条目及正常流程为准；未实测渠道不声明兼容。原业务仍为 `wechat-article-search-pro`，复用原客户端目录、统一账户与原请求。

需要 Python 3.10+ 和 HTTPS 网络，无需安装额外依赖。可用 `python3 --version`、`python3 scripts/gateway.py --help` 检查运行环境；先读 `service.md` 再执行业务。安装包不含服务端凭证，无需用户配置数据服务密钥。

导出目录由宿主按用户可访问的位置选择。导出结果包括 `index.md` 列表索引、各篇独立 Markdown；对已产生的绝对路径给出可打开/下载的文件链接。依赖身份的服务 API 链接不能当成公开下载地址。若宿主无本地执行或文件交付能力，如实告知运行条件，不冒称文件已保存。

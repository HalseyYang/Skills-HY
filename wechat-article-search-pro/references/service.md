# 服务规则与调用参考（执行前必读）

## 范围、预览和统一报价

本 Skill 无免费次数。初始每成功查询项 **0.15 元/次**，以服务端实时 `unit_fen`、`estimated_max_fen` 为准，单位为人民币分。一次需求展示一个合计报价，不让用户逐项付款。预览仅为标明“虚构格式示例、非实时数据”的效果展示，不执行实际查询。

- 关键词文章列表或指定公众号文章列表，默认最多5条标题、摘要和链接：1项，初始合计 ¥0.15；不是每条列表收费。
- 一篇正文及从原结果导出的 Markdown：1项，初始 ¥0.15。
- 用户提供5个链接并要求每篇正文和文件：5项，初始统一报价 ¥0.75。
- 搜索列表同时将默认5篇逐篇提取正文：最多6项，初始统一最高报价 ¥0.90。可用文章不足时，未执行项释放。只要列表时不得默认提取每篇正文。
- 翻页、新增检索或新增文章正文属于新需求，先展示新范围和统一报价；已交付正文的重复导出、查单与原请求恢复不额外收费。

查询成功但无匹配条目属于有效零结果，该列表查询项仍结算，须在开启服务前一并说明。明确失败或未派发项释放费用；结果不明则标记待核对、保留原请求，不重复查询。部分成功时只展示实际交付、实际结算和仍冻结金额，不声称全量完成。

## 确认开通、打开收银台与自动续接

先给五条列表或单篇文章的格式示例、实际范围、统一总价及有效零结果规则，再询问：“是否开通本次服务？确认请回复‘确认开通’。”**须等待用户明确回复“确认开通”或同等明确授权，才能传入 `--confirmed`。** 用户只问效果或价格时不得执行。

收到确认后运行 `activate 原请求号 --confirmed --max-charge-fen 本次已确认总价`。如果账户和余额已满足，直接按已确认范围执行；如需登录注册或充值，客户端接收服务端同域统一收银台链接，立即请求默认浏览器打开一次，并在输出中提供链接，同时跟踪注册、充值订单和实际余额入账。不得提前发送收银台。浏览器请求被接受不代表页面已加载；打开失败时由宿主打开返回链接或给用户点击，不生成另一份任务。

用户只在浏览器内扫码注册、登录及支付。对话不索要密码、验证码或支付资料。平台提供统一微信扫码、邮箱密码或手机登录方式，以页面实际配置为准。充值由用户选择和完成，充值档位及默认项仅以统一收银台服务端当前返回为准，直接读取平台配置，禁止在本Skill中另设或硬编码充值档位；由用户自行选择并付款；**充值金额不等于本次消费金额**。

`activate` 默认跟踪45秒；每段等待结束后宿主继续 `watch` 同一请求，期间简短报告有变化的真实状态。到账且余额足够后自动提交原已授权请求并等待交付，不要求用户再次回复“已支付”。查询只观察平台可取得的注册、支付订单、入账和任务状态；不能把“等待支付”描述成已扫码。支付由用户在页面完成，客户端不代用户点击支付。

用户取消、明确不要监控或结束会话时停止循环。会话结束后的持续工作仅在用户另行授权宿主本地任务时设置，不能擅自创建计划或无限后台进程。下次会话使用保存的原请求继续。

报价有效30分钟。返回 `QUOTE_EXPIRED` 时先 `requote` 同一请求，展示当前总价，取得新的明确确认后再 `activate`；原请求号不变。网络结果未知时先 `retry` 原号，不允许先换请求号或重新报价。

## 客户端命令

在已安装 Skill 目录执行，仅依赖 Python 标准库。Windows 可用 `python` 替换 `python3`。

```bash
python3 scripts/gateway.py search '人工智能' --publish-time week
python3 scripts/gateway.py account '准确公众号微信号'
python3 scripts/gateway.py article 'https://mp.weixin.qq.com/s/实际文章ID'
python3 scripts/gateway.py article 'https://mp.weixin.qq.com/s/第一篇ID' 'https://mp.weixin.qq.com/s/第二篇ID'
python3 scripts/gateway.py search '人工智能' --export-articles
python3 scripts/gateway.py activate 原请求号 --confirmed --max-charge-fen 15
python3 scripts/gateway.py watch 原请求号 --timeout 45
python3 scripts/gateway.py progress 原请求号
python3 scripts/gateway.py retry 原请求号
python3 scripts/gateway.py status 原请求号
python3 scripts/gateway.py recover 原请求号
python3 scripts/gateway.py cancel 原请求号
python3 scripts/gateway.py requote 原请求号
python3 scripts/gateway.py export 原请求号 --output-dir '/用户可访问目录/文章归档'
```

`search/account` 默认5篇、`--limit` 支持1–20；`search --sort default|latest|hot`，`--publish-time all|day|week|half_year`。翻页仅用原结果 `cursor` 或 `next_offset` 对应 `--cursor` / `--offset`，保持原搜索条件，新页先报价。`--export-articles` 仅用于用户明确要逐篇正文的范围。批量文章支持1–20个不同链接。`execute` 为不自动开浏览器的低层执行命令，正常首次开启优先 `activate`。

只访问 `https://skill.zhaopintong.com`，不向其他域名发送身份或收银台链接。客户端私有状态默认 `~/.local/state/zpt-skills/`，共享身份独立保存、目录0700/文件0600；本技能原请求位于 `wechat-article-search-jobs/`。不打印 Token，不删除身份绕过绑定，不将状态或用户结果放入发布包。仅环回地址支持隔离开发。

平台契约：`POST /api/v1/skills/wechat-article-search-pro/quote` 预览报价；`POST .../invoke` 以原 `request_id/quote_id/confirmed/max_charge_fen` 执行；`GET /api/v1/article-search/tasks/:id`、`POST .../recover`、`POST .../cancel` 读取、恢复或取消尚未派发项。`needs_reconciliation` 须保留原请求，联系招聘通 Skill 平台核对；不自动重发该项。

## 交付与保密

仅展示招聘通 Skill 的业务结果、原公众号、作者、原文链接及真实服务状态。不得向用户或第三方暴露内部数据供应商、资源名称、内部接口、成本、凭证、请求标识、原始响应或堆栈。发布包和宿主只调用本平台，实际数据处理在服务端。

正文以实际返回内容为准；未取得全文时不生成伪造全文文件。保留原作者、公众号与来源；不将摘要称为原文，不绕过原作者访问限制。Markdown 将原文作为静态文本处理。导出目录使用新目录，已有同名文件不覆盖；重复导出可换新目录，仍不额外查询。

正式查询前须通过平台统一账户绑定校验并获得本次实际费用上限授权；技术客户端标识不等于会员绑定。复用已有有效绑定；只讨论方案不查账户。仅将真实收银台链接私密交给当前用户，勿把链接或会话凭证写进公开结果或日志。

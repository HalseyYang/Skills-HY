---
name: wb-wechat-article-search
display_name: "公众号文章检索员"
display_name_en: "WeChat Article Retriever"
description: "按关键词检索微信公众号文章，返回标题、概要、发布时间、来源公众号与原文链接，并可导出为 JSON、Markdown 表格或 CSV。"
description_zh: "按关键词检索微信公众号文章，返回标题、概要、发布时间、来源公众号与原文链接，并可导出为 JSON、Markdown 表格或 CSV。"
description_en: "Searches WeChat public account articles by keyword and returns title, summary, publish time, source account and link, exportable as JSON, Markdown table or CSV."
examples_zh:
  - "搜一下最近关于人工智能的公众号文章"
  - "按关键词找公众号原文链接，导成一张表"
  - "整理这批文章的标题和发布时间"
examples_en:
  - "Search recent WeChat articles about AI"
  - "Find article links by keyword and export a table"
  - "List titles and publish dates of these articles"
version: "1.1.0"
author: "WorkBuddy"
category: "数据智能"
---
# 微信公众号文章检索

## 适用场景

- 用户要“搜某个关键词的公众号文章 / 最近文章”
- 需要拿到：标题、概要、发布时间、公众号名称、可访问链接
- 需要把结果整理成表格或清单，直接贴进报告、Word、Excel

## 三条使用路径（先判断走哪条）

| 场景 | 命令 | 说明 |
|---|---|---|
| 正常检索 | `node scripts/search_wechat.js "关键词"` | 联网抓取搜狗微信搜索结果 |
| 已有保存的页面 | `node scripts/search_wechat.js --file <结果页文件>` | 离线解析，不联网，可复现 |
| 只想验证能否跑通 | `node scripts/search_wechat.js --selftest` | 23 项断言，全程离线 |

**第一次使用、或环境不确定时，先跑 `--selftest`。** 输出形如 `自检结果: 23/23 通过（不联网）`，通过即代表解析器与环境正常，可直接进入检索。

无外网、或检索被拦截时，不要反复换关键词重试：改为让用户用浏览器打开搜狗微信把结果页另存为 HTML，再用 `--file` 解析；或先用 `--demo` 产出样例结构，说明数据待补。

## 命令与参数

```bash
node scripts/search_wechat.js "关键词" -n 10
node scripts/search_wechat.js "关键词" -n 20 -d 365 -f md
node scripts/search_wechat.js "关键词" -n 20 -f csv -o <输出文件>
node scripts/search_wechat.js --file <结果页文件> -f md
node scripts/search_wechat.js --demo
node scripts/search_wechat.js --selftest
node scripts/search_wechat.js --help
```

- `-n, --num`：返回条数，默认 10，上限 50
- `-d, --days`：只保留最近 N 天内、**有可解析发布时间**的文章；无时间的条目会被跳过并计数
- `-f, --format`：`json`（默认）/ `md` / `csv`
- `-o, --output`：写入文件；不写则打印到标准输出
- `--file`：解析本地保存的搜索结果页，不联网
- `--no-dedupe`：关闭按链接/标题去重（默认开启）
- `-r, --resolve-url`：逐条尝试解析 `mp.weixin.qq.com` 真实链接，失败率高属常态
- `--demo`：用内置示例页跑通全流程，离线产出 3 条样例
- `--selftest`：23 项离线自检

## 输出

JSON 结构固定为：`query`、`version`、`source`、`generated_at`、`filters`、`stats`、`articles`。

每条文章含字段：`title`、`url`、`summary`、`datetime`、`date_text`、`date_description`、`source`。

`stats` 给出抓取与过滤的账：`raw`（原始条数）、`duplicated`（去重）、`out_of_window`（超时间窗）、`undated`（无时间跳过）、`total`（最终条数）。汇报时把这份账一并给用户，避免“看起来少了几条”被误解为漏抓。

- `-f md`：直接输出带表头的 Markdown 表格 + 概要段落，可整段贴进文档
- `-f csv`：逗号分隔，含序号/标题/公众号/发布时间/时间描述/链接/概要，含逗号与引号的字段已转义，Excel 可直接打开
- 时间一律按**北京时间**（UTC+8）输出，与运行机器时区无关

## 能力边界（诉求触及时先说明，再干活）

底层是搜狗微信搜索，按相关度取前 N 条，不是全量：

- 按相关度排序，服务端没有可用的时间筛选；`-d` 是抓回结果后的客户端过滤，因此结果可能不完整。
- 无法枚举单个公众号的完整发文时间线或总篇数。
- 不含阅读量、点赞等互动指标。
- `--resolve-url` 受反爬限制，多数情况下拿不到真实链接，此时保留搜狗中间页链接，需提示用户用浏览器打开。

## 常见情况处理

| 现象 | 判断 | 处理 |
|---|---|---|
| 无结果（退出码 2） | 关键词过窄或数据源未收录 | 换更通用、少特殊字符的关键词重试一次；仍为空就如实告知“未检索到”，不外推“该主题没有文章” |
| 退出码 3 | 返回极短空页或验证页，被反爬拦截 | 停止连续请求，说明稍后再试；需要立即交付时改走 `--file` |
| 退出码 4 | 页面里没有 `ul.news-list` | 说明保存的不是搜索结果页，请重新另存或改在线检索 |
| `undated` 计数偏高 | 部分条目页面上没有发布时间 | 只报有时间的条目，并注明有多少条无时间，不做时间推测 |

## 注意事项

- 仅用于学习和研究，不做大规模抓取；请求间已内置节流，不要改小。
- 遵守目标站点的使用条款；不要用本工具批量转载或商业采集。
- 结果只做索引与摘要，引用原文时保留标题、公众号与链接，注明出处。

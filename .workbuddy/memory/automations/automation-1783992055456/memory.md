# Automation: Git 自动同步 skills 目录

## 任务
检查 `~/.workbuddy/skills/` 的 Git 变更，有变更则 `git add . && git commit -m "Auto-sync: <date> skill updates" && git push origin main`。

## 关键环境事实（重要，每次运行先读）
- 仓库：`https://github.com/HalseyYang/Skills-HY.git`，分支 `main`。
- **2026-09-11 修复**：remote URL 原先内嵌了一个**已失效**的 classic PAT（`ghp_...`，GitHub API 返回 401）。
  该失效凭据会导致推送静默卡死（HTTP/2 + 无效凭据协商挂起，无任何输出，可挂 9 分钟以上）。
  已执行 `git remote set-url origin https://github.com/HalseyYang/Skills-HY.git` 移除内嵌凭据。
- **有效凭据来源**：Windows 凭据管理器（Git Credential Manager, `credential.helper=manager`），
  存有用户 `HalseyYang` 的有效 OAuth token（`gho_...`，API 200，对目标仓库有写权限）。
- 其他 git 配置：`http.sslbackend=openssl`；`http.postbuffer=524288000`；`http.lowspeedtime=999999`。

## 推送前必做的稳妥前缀
```
cd ~/.workbuddy/skills && GIT_TERMINAL_PROMPT=0 git -c http.version=HTTP/1.1 push origin main
```
- `GIT_TERMINAL_PROMPT=0`：避免无人值守时弹出图形化凭据输入框导致永久挂起。
- `-c http.version=HTTP/1.1`：绕开 Windows 上 Git 走 HTTP/2 时可能的推送挂起。

## 已知无关噪音
- `humanize-ppt` 是嵌套 git 仓库（gitlink 160000），但 `.gitmodules` 中**无对应 mapping**，
  其内部 `SKILL.md` 常处于 dirty 状态，父仓库始终显示 ` M humanize-ppt`。
  非本任务范围，**不要**尝试修复或清理。
- `git add .` 后若仍有残留，优先排查嵌套仓库/子模块，而非重复提交。

## 执行历史
- **2026-09-11**：79 项变更（73 修改 / 1 删除 / 5 新增，含新技能 `branded-16-9-html-deck`、`pptx-template-clean-rebuild`）。
  提交 `e9d28ee`。首次推送卡死 → 诊断出内嵌 PAT 失效 → 改用凭据管理器 + HTTP/1.1 → 推送成功
  （`<sha>..e9d28ee main -> main`），remote/local HEAD 一致。已修复 remote URL 并清理临时文件。
- **2026-09-18**：规模最大的一次。834 files changed, +10217 / -143096。
  主要为大批旧 skill 目录整体删除（canvas-design / nuwa-skill / huashu-design / brainstorming /
  regulatory-affairs-* / mdr-745-specialist 等），新增 `bioray-ppt-delivery`、`fda-510k-pathway`、
  `hfe-human-factors`、`mdr-tech-doc-generator`、`medical-device-clinical-evaluation`、
  `medical-device-techfile-sted`、`pms-vigilance-minder`、`standard-interpretation`、
  `wechat-topic-research`、`global-device-safety-surveillance`。提交 `203d0fe`，
  首次推送即成功（`e9d28ee..203d0fe main -> main`，HTTP/1.1 前缀生效，耗时仅 5s）。
  工作树干净。
  经验补充：`GIT_TERMINAL_PROMPT=0 git -c http.version=HTTP/1.1 push` 前缀目前稳定，无需重试逻辑；
  本次全流程（add/commit/push）后台执行合计约 12s。

- **2026-09-26**：43 files changed, +3715 / -36。35 个 `_skillhub_meta.json` 修改（skillhub 元数据批量刷新）+ 新技能 `literature-search-strategy/`（含 3 个生成脚本和 sources-registry）。提交 `7d79272`，HTTP/1.1 前缀推送一次成功（`203d0fe..7d79272 main -> main`）。

- **2026-10-03**：20 files changed, +21 / -19（19 个 `_skillhub_meta.json` 修改 + 本自动化 memory.md）。
  本地提交成功 `d60294b`。**推送失败**：连续两次均连接层失败
  （第 1 次 `Recv failure: Connection was reset`，第 2 次 `Failed to connect to github.com:443 after 21251 ms`）。
  `curl https://github.com` 返回 `000`，确认是**本机到 GitHub 的网络不通**，与 PAT / SSL / HTTP 版本无关。
  结论：**变更已安全落在本地 commit，未丢失**；下次运行若网络恢复，直接 `push origin main` 即可补推（无需重新 commit）。
  排查提示：遇 `Connection was reset` / `Failed to connect` 且 curl 返回 000，优先判断网络/代理问题，不要反复重试或改动 git 配置。

- **2026-10-09**：20 files changed, +26 / -19（19 个 `_skillhub_meta.json` 修改 + 本 memory.md）。
  提交 `7c2ad2a`。**本次网络已恢复**：`curl https://github.com` 返回 200。
  推送一次成功，且把上次（10-03）遗留的本地提交 `d60294b` 一并补推
  （`7d79272..7c2ad2a main -> main`）。工作树干净，本地/远程 HEAD 一致。
  教训确认：网络中断时不要改 git 配置，等恢复后直接 push 即可自动补推历史 commit。

- **2026-10-17**：30 files changed, +524 / -203。17 个 `_skillhub_meta.json` 修改 +
  `pms-vigilance-minder` 技能大更新（SKILL.md 修改、删除 `_icon.png` 与旧版
  `2026-self-study-pms.md`，新增 6 个 references 文档）+ 本 memory.md。
  提交 `243e8d5`，HTTP/1.1 前缀推送一次成功（`7c2ad2a..243e8d5 main -> main`，耗时 5s）。

- **2026-10-23**：46 files changed, +1494 / -2073。核心为三个法规技能的内容重构：
  `fda-510k-pathway`、`hfe-human-factors`、`mdr-tech-doc-generator` 的 SKILL.md 修改 +
  删除各自的 `2026-self-study-*.md` 旧文档，新增 11 个 audit/submission 类 references
  （audit-grade-deliverable-standards、fda-deficiency-playbook、se-comparison-audit-template、
  hfe-submission-templates、ai-act-compliance-checklist、cer-audit-guide、eudamed-registration-guide、
  gspr-annex1-full-checklist、nb-rejection-database 等）；删除 `mdr_gap_analyzer.py`；
  `pms-vigilance-minder` 恢复 `_icon.png`；另有 19 个 `_skillhub_meta.json` 元数据刷新。
  提交 `734b543`。网络 `curl` 返回 200，HTTP/1.1 前缀推送一次成功
  （`243e8d5..734b543 main -> main`）。工作树干净，本地/远程 HEAD 一致。

- **2026-11-06**：24 files changed, +50 / -375。19 个 `_skillhub_meta.json` 元数据刷新 +
  `find-skills` 技能更新（SKILL.md/README.md/_meta.json 修改，删除 LICENSE）+ 本 memory.md。
  提交 `a1170cc`，HTTP/1.1 前缀推送一次成功（`734b543..a1170cc main -> main`）。工作树干净。

- **2026-11-13**：85 files changed, +12809 / -23。主要为本月新增的一批微信文章搜索类技能
  （wechat-article-search 及其变体 8 个目录、hbz/jingyan/wb/wechat-article-collector/
  wechat-article-search-pro 等）+ ima-skills 大重构（新增 knowledge-base/notes 子技能与
  .history，删除 _icon.svg/workbuddy.json）+ `.backup-ima-skills-20261109140934` 备份目录 +
  4 个 `_skillhub_meta.json` 刷新 + 本 memory.md。
  提交 `2efd304`，HTTP/1.1 前缀推送一次成功（`a1170cc..2efd304 main -> main`）。
  工作树干净，本地/远程 HEAD 一致。

- **2026-11-20**：13 files changed, +20 / -12。12 个 `_skillhub_meta.json` 元数据刷新 +
  本 memory.md。提交 `57f3e35`，HTTP/1.1 前缀推送一次成功（`2efd304..57f3e35 main -> main`）。
  工作树干净。

- **2026-11-27**：15 files changed, +862 / -693。12 个 `_skillhub_meta.json` 元数据刷新 +
  `wb-wechat-article-search` 技能大更新（SKILL.md、_skillhub_meta.json、scripts/search_wechat.js 均改动）
  + 本 memory.md。提交 `404152a`。推送首次连接层失败（`Failed to connect to github.com:443 after 21053 ms`），
  但 `curl` 返回 200 → 判定为间歇性网络抖动，非凭据/SSL 问题；重试一次即成功
  （`57f3e35..404152a main -> main`）。本地/远程 HEAD 一致，工作树干净。
  经验补充：curl 200 但 push 连接超时时，先复测 curl 再原样重试 push 一次即可，勿改 git 配置。

- **2026-12-04**：13 files changed, +20 / -12。12 个 `_skillhub_meta.json` 元数据刷新 +
  本 memory.md。提交 `a61365a`，HTTP/1.1 前缀推送一次成功（`404152a..a61365a main -> main`）。
  工作树干净（memory.md 本条摘要将在下次运行随提交入库）。

## 记录习惯
- 每次运行：先读本文件；结束后仅追加一行执行历史摘要（日期 / 变更规模 / commit sha / 是否成功）。
- 不写入完整输出或文件清单正文。

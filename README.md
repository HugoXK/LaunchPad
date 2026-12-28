# #355 截图证据（base / head 全应用）

本分支只为 PR #355 的评审提供可持久访问的截图证据：不属于产品代码，不参与 PR，合并后保留（评审可随时复核）。

## 采集版本

| 侧 | 提交 | 工作区 |
| --- | --- | --- |
| base | `4283c8ecb7e6a948527f170257eb62c1c2da2395`（采集时的 `upstream/main`） | `git worktree add <dir> upstream/main --detach` |
| head | `ae7c42e300903d91d3e5178365f92cbea77699de`（PR #355 头提交） | PR 工作区（`feat/56-personal-executor`） |

## 采集命令

两侧都使用仓库自带的 Playwright 配置与真实控制面 fixture（`test/e2e/fixtures/management-fixture.mjs`），
临时 spec 放在各自工作区的 `test/e2e/` 下（副本见 `capture/`，未提交进 PR）：

```sh
npm run build   # ST/E2E 从 dist/ 导入
SHOT_DIR=<输出目录> npx playwright test -c test/e2e/playwright.config.mjs test/e2e/shot-base-temp.spec.mjs   # base
SHOT_DIR=<输出目录> npx playwright test -c test/e2e/playwright.config.mjs test/e2e/shot-head-temp.spec.mjs   # head
```

## 采集方式与真实性

- 浏览器：Chromium（Playwright），视口 `1440×900` 与 `390×844`，`page.screenshot({ fullPage: true })`（整页上下文，含侧栏与外壳）。
- 真实控制台登录（`administrator`），真实路由渲染；页面、侧栏、会话页、设置页都是真实前端与真实后端接口。
- base：会话页由 fixture 的桩模型回一句 SSE 文本（`任务在等待项目电脑就绪。`）；UI 与接口真实。
- head：个人本机执行器设备按真实 HTTP 协议驱动（`/personal-executors/pair`、`/hello`、`/turns`、`/turns/<id>/events`），
  与已提交的 `test/e2e/management/personal-assistant-executor.spec.mjs` 完全一致；控制台侧的执行方式状态、在线/离线文案、
  离线失败提示与新增设置页均为真实渲染。离线状态通过把 `personal_executors.last_seen_at` 置为 90 秒前得到（阈值 45 秒）。

## 文件对照

| 页面 | base | head |
| --- | --- | --- |
| 管理助手会话页（执行方式状态 / 离线失败） | `base-management-1440.png`、`base-management-390.png` | `head-conversation-online-1440.png`、`head-conversation-online-390.png`、`head-conversation-offline-1440.png`、`head-conversation-offline-390.png` |
| 新增「个人本机执行器」设置页 | base 无此页 | `head-settings-paired-1440.png`、`head-settings-paired-390.png`（设备已配对、路由偏好尚未切换）、`head-settings-routed-1440.png`、`head-settings-routed-390.png`（偏好已保存为个人本机执行器） |
| 工作台 | `base-workbench-1440.png`、`base-workbench-390.png` | `head-workbench-1440.png`、`head-workbench-390.png` |
| 项目 | `base-projects-1440.png`、`base-projects-390.png` | `head-projects-1440.png`、`head-projects-390.png` |
| 飞书会话 | `base-conversations-1440.png`、`base-conversations-390.png` | `head-conversations-1440.png`、`head-conversations-390.png` |

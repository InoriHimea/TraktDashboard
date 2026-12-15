# TraktDash RSS 推送 · M1

独立、无需构建或安装依赖的 Chrome / Edge Manifest V3 扩展。中文 popup；默认只保存 RSS 草稿，也可明确选择创建**禁用任务**。扩展没有启用任务、下载、NAS 登录或 provider 请求能力。

## 加载未打包扩展

需要 Chrome / Edge 127 或更新版本（使用 `chrome.action.openPopup` 与 `storage.session`）。

1. Chrome 打开 `chrome://extensions`；Edge 打开 `edge://extensions`。
2. 手动打开「开发者模式」，点击「加载已解压的扩展」。
3. 选择目录 `/Users/inorihimea/kiro/trakt-dashboard/extensions/rss-push/`，不要选择仓库根目录。
4. 可自行将扩展固定到工具栏。代码修改后，在扩展管理页手动点击「重新加载」。

这些是用户手动操作指南；本实现不自动安装扩展，不发布应用商店。

## Dash 配对与主机权限

1. 在支持 M1 的 Dash RSS 页面中签发一个**受限扩展配对 opaque token**，仅使用 `rssx_…` 格式。请按 Dash 提示设置来源 / 模板等权限，并保管好 token。
2. 打开扩展的「Dash 配对与权限」，输入完整 origin，例如 `https://dash.example.com` 或 `http://192.168.1.20:3000`。不要附带 `/rss`、其他路径、查询、片段或账号密码。
3. 填入该 token，点击「保存并授予此站点权限」，在浏览器提示中只授权所配置的 Dash 主机。**不是 NAS 密码，不是应用普通 JWT**；扩展不会要求这些凭据。
4. 配对后自动获取模板。模板须在 Dash 预先建立，且来源应为 `mikan` 或 `kisssub`。
5. 可在相同 origin 下替换 token；留空保留原 token。切换 origin 必须重新提供 token，并会撤回旧主机权限。有未确认推送时不能切换 origin。

接受任意用户配置的 HTTPS origin。HTTP 仅允许明确确认后的 RFC1918 IPv4、loopback、IPv4 link-local、IPv6 ULA / link-local；`localhost` 与 `.localhost` 也属于 loopback。**公网 HTTP 一律拒绝**；任意 `.lan` / 自定义域名不能仅凭复选框证明是内网，请改用 HTTPS 或私网 IP。HTTP 即使在内网也会明文传输 token。

Manifest 的 `optional_host_permissions` 声明 HTTP(S) 可选范围，**不会自动获得全站权限**。运行时只向用户申请一个 Dash 主机。Chromium 主机权限不能按端口隔离；后台仍严格绑定完整 origin（含端口）和两个固定路径，其他端口与路径不能接收 token。

## 推送操作

1. 在 `mikanani.me` / `mikanime.tv` / `kisssub.org`（含 `www`）页面打开 popup，点击「读取当前页 RSS」。只有这次点击才通过 `activeTab + scripting` 查看当前活动页中的明确 RSS 链接：RSS 路径，或声明 RSS / Atom MIME 的 alternate 链接。找不到就手工粘贴，**不猜测私有订阅 URL**。
2. 也可对这些站点的明确 RSS 链接右键，选择「推送此 RSS 到 TraktDash…」。临时保存链接并尝试打开 popup。若浏览器策略阻止自动展开，请点击工具栏图标继续。
3. 选择与 feed 来源一致的模板，填写 TMDB 剧集 ID、作品名、季号及可选 alias（留空默认作品名）。M1 每次传一个 alias。
4. 可同时填写起止集数；也可同时留空。必须手动勾选「此 feed 仅含这一季」和「已核对绑定」。修改字段会取消确认。
5. 默认「保存草稿」。若选「创建禁用任务」，成功明确显示 **`created-disabled`：已创建禁用任务，未启用、未下载**。确认后一次点击只发送一个 POST。
6. 通过「打开 Dash RSS 页面」继续核对。打开地址始终是 `{origin}/rss`，query 中不附加 RSS、token 或 draftId。

M1 绑定限制与 API 同步：正整数 TMDB ID；季号 **1–99**（特别篇 0 暂不支持自动编排）；作品名最多 **120** 字；alias 最多 **80** 字（作品名超过 80 字时须填写短 alias）；起止集数 **1–9999**、成对递增且范围最多 **200** 集。

## 请求、重试与 uncertain

- 唯一 `requestId` 由后台 `crypto.randomUUID()` 生成，在发送 POST **之前**连同精确 body 保存到 `storage.session`。
- 每次请求 15 秒超时，不自动重发。网络错误、超时、429 / 部分服务端错误可点击「相同请求 ID 重试」，沿用原 ID 与原 body；重试不能修改绑定或切换 origin。
- popup 关闭不生成新请求。后台若曾中断，重新打开 popup 会恢复 session 请求状态，仍不自动 POST。
- `uncertain`、`submitting`、409、成功 HTTP 但响应破损 / 无法验证均不是成功。对于明确 uncertain 状态，**没有重试操作**。请打开 Dash 核对，只有手动确认已核对后才能结束该请求。
- `failed`、401 / 403、错误响应不展示成成功；原始服务端错误内容可能含私有 feed query，不在 popup 回显或保存。
- 30 分钟后，未完成请求中的私有 RSS / 绑定被清理，保留无 feed 的 session `uncertain` 阻挡记录，避免默默产生第二个 ID。已完成请求立即清理完整 body。
- **浏览器重启、扩展重载 / 禁用等可能清空 session 及请求 ID**。若上次请求未确认，请先在 Dash 核对再创建新请求；跨浏览器重启的幂等恢复不在 M1 范围内。

## 隐私与权限边界

- `storage.local` 只存 Dash origin、受限配对 token、用户 HTTP 确认；不使用 sync。token 不是系统钥匙串加密存储；请按最小权限签发，必要时在 Dash 撤销 / 轮换。
- 右键 pending 私有 RSS **只存 `storage.session`**，10 分钟过期，由 1 分钟清理 alarm / 打开 popup 时检查。popup 消费后立即删除；浏览器关闭也清除。手工输入和发现候选只存在 popup 内存；发起请求后原 body 暂存 session 以保持幂等重试。
- local 与 session 均设为 `TRUSTED_CONTEXTS`；popup 只得到 `hasToken`，不会从后台读取保存的 token。
- 无 `cookies` / `tabs` 权限、无常驻 content script、无全 tab 查询、无外部脚本、无外部消息接口或 web-accessible resources。不读取 cookie、页面正文、表单或 NAS 配置。
- 唯一网络调用是已配置 Dash origin 的 `GET /rss-extension/templates` 与 `POST /rss-extension/push`，使用 `Authorization: Bearer rssx_…`；`credentials: omit`、`redirect: error`、`no-referrer`、`no-store`，拒绝转发 token 到重定向目标。
- 网页内容无法改变 Dash origin、选择任意接口或启用下载。页面文字只用 `textContent` / 原生 option 输出，绝不作为 HTML 执行。
- 「移除配对」清除本地保存和主机权限，但**不会**撤销服务端 token；须在 Dash 操作。有未确认请求时需先核对 / 结束请求。

## 接口及代码

仅使用 `packages/types/src/rss.ts` 的既有合同，不导入应用代码或共享依赖：

- `GET {origin}/rss-extension/templates` → `{ data: [{ id, name, source }] }`
- `POST {origin}/rss-extension/push` → `{ data: { draftId, status, remoteTaskId, error } }`
- POST body：`{ requestId, feedUrl, templateId, binding: { tmdbId, season, title, aliases, confirmSingleSeasonFeed, episodeStart?, episodeEnd? }, mode: "draft" | "create-disabled" }`

`core/urls.mjs`：纯 URL / token 校验；`core/rss.mjs`：纯 RSS 发现、模板与绑定校验；`core/requests.mjs`：可注入 fetch 的固定接口请求与纯重试状态；`controller.mjs`：可注入 Chromium API 的后台权限 / session 流程；`background.mjs`：MV3 事件接线；`popup.*`：原生中文 UI。

## 实际单测

Node 20 或更新版本，无依赖、无构建步骤：

```bash
node --test /Users/inorihimea/kiro/trakt-dashboard/extensions/rss-push/test/*.test.mjs
```

测试使用 Node 内置 `node:test` / `assert` / `Response` 与内存 Chromium mock，**不会访问网络、NAS 或 RSS provider，不会安装浏览器扩展**。覆盖来源与公网 HTTP 拒绝、明确 RSS 发现、MV3 权限与静态 popup、防注入、固定请求路径 / cookies / redirect、安全状态与相同 requestId 重试、并发去重、worker 重启恢复、session 清理、错误不误报成功及 uncertain 禁止重发。真实浏览器加载与实际 Dash 配对需按上面步骤由用户手动验收。

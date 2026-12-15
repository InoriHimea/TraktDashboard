# 云盘备份配置指南（Google Drive / OneDrive）

Trakt Dashboard 的数据库备份支持四种目标：**WebDAV、S3 兼容存储、Google Drive、OneDrive**。

- **WebDAV / S3** 在 设置 → 备份 页填入服务器地址与凭据即可（自托管场景推荐，
  例如备份到 NAS 自带的 WebDAV 服务或 SeaweedFS）。备份镜像必须带与服务端主版本匹配的
  `pg_dump`；当前 PostgreSQL 17 部署需要 PostgreSQL 17 客户端。
- **Google Drive / OneDrive** 使用 OAuth 设备授权流（Device Flow），需要你**自己注册一个
  OAuth 应用**并把凭据配置到环境变量。未配置时，设置页会隐藏对应卡片并显示"备份已禁用"
  提示——这是预期行为，不是故障。

本文档说明如何注册应用、拿到凭据、完成配置。

---

## 为什么需要自备凭据？

设备授权流要求一个"应用身份"（client id）。公共项目如果内置一份共享凭据，等于把配额和
安全边界交给所有部署者共用，且 Google/Microsoft 的审核政策也不允许。自托管项目的惯例
（rclone、restic 等同理）是每个部署者注册自己的应用——免费、一次性、约 10 分钟。

---

## Google Drive

### 1. 创建 Google Cloud 项目并启用 Drive API

1. 打开 [Google Cloud Console](https://console.cloud.google.com/)，创建一个新项目
   （名字随意，如 `trakt-dashboard-backup`）。
2. 左侧菜单 → **API 和服务 → 库**，搜索 **Google Drive API**，点击**启用**。

### 2. 配置 OAuth 同意屏幕

1. **API 和服务 → OAuth 同意屏幕**：
    - User Type 选 **外部（External）**（个人账号唯一选项）。
    - 应用名称、支持邮箱随意填写。
    - 范围（Scopes）这一步可跳过——设备流会在授权时动态请求 `drive.file`。
2. **测试用户**：把你自己的 Google 账号加入测试用户列表。
    > 外部应用保持“测试”状态时，包含 `drive.file` 范围的 refresh token 通常 7 天后失效，
    > 因此不能作为长期自动备份使用。个人长期使用应将同意屏幕切到“生产”状态；
    > 范围的验证要求以 Google Cloud Console 当时显示的提示为准，不要跳过审批提示。

### 3. 创建 OAuth 客户端（关键：类型选"电视和受限输入设备"）

1. **API 和服务 → 凭据 → 创建凭据 → OAuth 客户端 ID**。
2. 应用类型选择 **电视和受限输入设备（TVs and Limited Input devices）**——设备授权流
   只有这个类型支持。
3. 创建后得到 **客户端 ID**（形如 `xxxx.apps.googleusercontent.com`）和**客户端密钥**。

> 本项目使用 `https://www.googleapis.com/auth/drive.file` 范围（仅能访问应用自己创建的
> 文件），它在 Google 设备流的允许范围列表内。备份文件存放在你云盘的
> `MediaDashBackups/` 目录。

### 4. 配置环境变量

在部署目录的 `.env`（或 docker-compose 的环境变量）中加入：

```bash
GDRIVE_CLIENT_ID=xxxx.apps.googleusercontent.com
GDRIVE_CLIENT_SECRET=GOCSPX-xxxxxxxxxxxxxxxx
```

重启 API 容器后，设置 → 备份 页会出现 Google Drive 卡片，点击**连接**，按提示访问
验证链接并输入代码完成授权。此项目的备份实现使用 Google **设备码流程**；
OAuth 客户端应选“电视和受限输入设备”，而非桌面客户端。后台会将刷新令牌加密保存在数据库中，
因此迁移或恢复数据库时必须同时保留当前 `API_SECRET`，并限制数据库备份的访问权限。

---

## OneDrive

### 1. 注册 Azure 应用

1. 打开 [Azure Portal — 应用注册](https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade)，
   点击**新注册**。
2. 名称随意（如 `trakt-dashboard-backup`）；**受支持的账户类型**选
   **任何组织目录中的账户和个人 Microsoft 账户**（即 common 租户）。
3. 重定向 URI **留空**（设备流不需要）。

### 2. 允许公共客户端流

1. 进入刚创建的应用 → **身份验证（Authentication）**。
2. 底部 **高级设置 → 允许公共客户端流（Allow public client flows）** 切换为 **是**——
   设备授权流必须开启此项。

### 3. API 权限

1. **API 权限 → 添加权限 → Microsoft Graph → 委托的权限**。
2. 勾选 **Files.ReadWrite** 与 **offline_access**（后者用于 refresh token）。
   个人账户无需管理员同意。

### 4. 配置环境变量

应用概览页的**应用程序(客户端) ID** 即所需凭据（OneDrive 设备流是公共客户端，
**不需要**密钥）：

```bash
ONEDRIVE_CLIENT_ID=00000000-0000-0000-0000-000000000000
```

重启 API 容器后，在设置 → 备份 页点击 OneDrive 的**连接**完成设备授权。备份文件
存放在 OneDrive 的 `MediaDashBackups/` 目录；新版 API 在首次上传前会自动创建该目录。
个人版 Microsoft 账户需确保应用注册时允许个人账户使用；本项目使用 `/common` 设备码端点，
不需要客户端密钥或回调地址。

---

### 多目标自动备份与验收

1. 在 Unraid 的 API 容器模板中增加对应环境变量（`GDRIVE_CLIENT_ID`、
   `GDRIVE_CLIENT_SECRET`、`ONEDRIVE_CLIENT_ID`）；重建前保留原环境、固定 IP、
   `SYNC_SCHEDULER_ENABLED=false`，并继续使用 host bind，禁止匿名卷。API 镜像需包含
   `pg_dump`，数据库为 PostgreSQL 17 时使用 17 版客户端。
2. 在 Dashboard 的**设置 → 备份**中分别连接 Google Drive 和 OneDrive。这一步需由
   账号所有者亲自在服务商页面输入设备码并同意授权；不要把 token 写入 `.env` 或仓库。
3. 每连接一处，先选择该目标手动备份，确认运行记录为成功、云端能列出该文件，
   再下载并用 `gzip -t` 与 `pg_restore` / `psql` 在**隔离数据库**试还原；不要在生产库试恢复。
4. 设置备份间隔（例如 24 小时）。若要自动同时备份到所有已连接目标，将
   `activeProvider` 设为 `null`；指定 `s3` 等单个目标时自动任务只写该目标。
   `SYNC_SCHEDULER_ENABLED=false` 仅禁用 Trakt 自动同步，独立的备份调度仍能运行。
5. 保留至少一个与主库不同设备/地点的副本。SeaweedFS 和 PostgreSQL 如果在同一台
   Unraid 机器上，S3 备份不算异地灾备；另选 Google Drive、OneDrive、WebDAV 或
   加密后离线复制到独立 NAS，并定期验证可还原。

---

## WebDAV 路径与兼容边界

2026-10-16 TD-011为本地路径增强，真实服务兼容/发布部署仍待独立验收；本轮只使用mock与loopback合成HTTP，没有访问真实云端或删除备份。实现与证据见`.plan/plan-20261016.md`及根`TODO.md`。

- 配置URL应是最终HTTP(S)目录地址，客户端在其完整多层路径下追加`MediaDashBackups/`，不是在任意同名目录中操作。用户名/密码仍通过独立字段提供，不放进URL，不使用query或fragment（包括单独的`?`/`#`）。
- 所有WebDAV认证请求均拒绝自动重定向；MKCOL与PROPFIND使用带尾斜杠的备份目录URI。若服务仍返回重定向，需由操作者确认正确的最终URL，不会自动带认证跟随。
- 上传只接受叶子文件名，并在MKCOL前校验和编码。普通中文、内部空格与合法编码的普通百分号可用；下载/删除href可为备份目录相对路径、站点绝对路径或同origin完整URL。
- 包含性始终按编码后的完整备份目录前缀判定；仅对单段进行最多4层的负向解码检查。越界、dot段、分隔符、控制字符、非法/过深编码、路由歧义字符以及目录形态目标都会拒绝，不靠解码整条路径后猜测包含性。
- 编码十六进制大小写等价；其它表示差异（例如配置中的`%61`与服务器返回的`a`）会保守拒绝。含冒号、分号、井号、问号、段尾点/空格或歧义百分号编码的名称不在当前兼容范围，不能宣称支持任意合法WebDAV文件名。
- 列表先还原href的XML文本实体，再验证URL与路径；坏条目单独跳过，返回已验证的规范fileId。保留既有`D:response`响应形态兼容，遇到任意前缀/默认命名空间的collection标记均保守排除，不宣称完整通用XML命名空间解析。
- `.gz`后缀和无尾斜杠不能单独证明服务端对象一定不是collection；缺少/失实/变化的类型元数据，以及额外Unicode或非标准路径归一化语义，不能由客户端URI校验提供普遍安全保证。正式使用仍需对所选服务器单独验收，不用本轮合成结果代替生产验证。

---

## 常见问题

| 现象                                      | 原因与处理                                                            |
| ----------------------------------------- | --------------------------------------------------------------------- |
| 设置页看不到 Google Drive / OneDrive 卡片 | 对应环境变量未配置（这正是本文要解决的）；配置后需重启 API            |
| GDrive 授权 7 天后失效                    | Google 项目处于"测试"状态时 refresh token 只有 7 天，见上文"发布应用" |
| GDrive 报 `access_denied`                 | 你的账号不在 OAuth 同意屏幕的测试用户列表里                           |
| OneDrive 报 `invalid_client`              | "允许公共客户端流"未开启                                              |
| 不想折腾 OAuth                            | 用 WebDAV 或 S3——功能完全一致，配置只要一分钟                         |

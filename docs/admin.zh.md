# 管理员控制台

[English](admin.md) · [返回 README](../README.zh.md)

管理员控制台默认关闭，公开排行榜与客户端上报无需启用后台即可独立运行。

## 启用与登录

在 `RANKING_WEB_DIR` 之外准备私有 JSON 配置文件，设置 `RANKING_ADMIN_CONFIG_FILE` 并重启服务：

```json
{
  "username": "admin",
  "password": "replace-with-strong-password-12-to-72-bytes"
}
```

- **用户名**：`3`–`64` 位 ASCII 字母、数字、`_`、`.`、`-`，首字符为字母或数字（区分大小写）。
- **密码**：`12`–`72` 字节（bcrypt 上限），无默认密码。
- **文件权限与格式**：建议设为 `0600` 或 `0640`（或服务身份可读的更严格只读权限，如 `0400`/`0440`）；权限过宽时仅在启动日志输出警告而不再阻止启动。支持普通文件以及容器 Secret 挂载或命名管道（非目录、体积 ≤`8192` 字节），并忽略未知扩展 JSON 字段。配置文件仍不得位于 `RANKING_WEB_DIR` 内（符号链接指向其中同样拒绝）。配置缺失、为目录或格式非法会阻止启动且不回显文件内容。账号变更需修改文件并重启生效（不支持热更新）。

启用后，页面顶部显示**登录**，登录后切换为**控制台**（`/admin/leaderboards`）。访问 `/admin` 或 `/admin/` 会 `302 Found` 跳转至 `/admin/leaderboards`，`/admin/{login,leaderboards,accounts,users}/` 尾斜杠路径亦会重定向至无尾斜杠规范路径。`GET /v1/admin/session` 对未登录访问仅返回后台启用与登录状态。

## 普通管理员管理

主管理员（配置账号）可访问 `/admin/accounts` 查看、新增或删除存储在 SQLite `admin_accounts` 中的普通管理员（仅保存 bcrypt 哈希）。

- 普通管理员无权查看或增删管理员账号。
- 用户名唯一，主管理员用户名为保留名（重启时若与已有普通管理员重名将拒绝启动）。
- 删除普通管理员会立即撤销其全部活跃会话；同名重建会分配新 ID，无法继承旧 Cookie。忘记密码时由主管理员删除重建。账号在重启后保留，会话不保留。

## 用户检索与榜单治理

主管理员与普通管理员均可访问 `/admin/users` 与 `/admin/leaderboards`。

- **用户管理（`/admin/users`）**：列出所有已注册席位（含未上报、正常、封禁及主动退出席位，不含管理员账号），显示内部 ID、头像/昵称（默认优先展示经白名单校验的 GitHub `avatar_url` 并附带 `referrerpolicy="no-referrer"`，缺失或加载失败时依次回退至席位内置 `avatar_id`、目录默认头像与品牌中性图标）与实例 `server_id`、注册 UTC 时间、席位状态（正常 / 已封禁 / 已退出）与榜单状态（正常在榜 / 已下榜 / 未在榜）。`GET /v1/admin/users` 返回 `id`、`github_id`、`server_id`、`display_name`、`avatar_id`、可空 `avatar_url`、`disabled`、`withdrawn`、`ranking_hidden`、`created_at`，并支持 `disabled`、`hidden`、`withdrawn` 布尔筛选。单个搜索框（`q`，自动清理首尾空白）同时支持昵称字面子串、精确正整数 `id` / `github_id` 以及不区分大小写的 `server_id` 子串查询，采用游标分页（默认每页 `50` 条，接口上限 `100` 条），绝不返回凭据、摘要或日报正文。
- **封禁 / 解封（`disabled`）**：作用于该 `client_id` 席位及其全部上报端（默认仅改变当前席位，同账号其他已有席位不受影响；但只要仍有席位封禁，该账号就不能创建新席位）。封禁后拒绝后续上报（包括已鉴权但尚在等待最终写事务的请求），并从全部五榜、六个后端周期及评分参考样本中排除，不删除历史统计。状态接口显式设置 `disabled: true/false`（幂等）。
- **按 GitHub 账号封禁 / 解封（API）**：`PUT /v1/admin/users/{id}/ban` 传 `{"disabled":true,"scope":"github_account"}`，其中 `{id}` 为 `github_id`，一次变更全部已有席位；传 `false` 批量解封。须通过同源和 CSRF 校验，未知账号返回 `404`。省略 `scope` 时 `{id}` 仍指 `client_id`。
- **下榜 / 恢复（`ranking_hidden`）**：同时提供于 `/admin/users` 列表操作列（方便直接治理未进入前百名的用户）以及 `/admin/leaderboards` 的**当前榜单**与**已下榜用户**视图。下榜在评分**之前**将该席位从全部五榜、六个后端周期及参考样本中排除，但仍继续接收其每日上报，直到管理员手动恢复；跨自然周期或重启不会自动清除。
- **手动同步模型目录（`POST /v1/admin/models/refresh`）**：当服务端配置了 `RANKING_MODELS_URL` 时，已登录的 `GET` / `POST /v1/admin/session` 响应会附带 `"models_refresh_enabled": true`（未登录响应仍保持 `{"enabled": bool, "authenticated": false}`），主管理员与普通管理员均可在 `/admin/leaderboards` 的“刷新榜单”旁看到“同步模型”按钮。点击后会发起无请求体的同源 + `X-CSRF-Token` `POST /v1/admin/models/refresh` 请求，与后台定时拉取共用单飞合并锁（防止并发连点重复拉取，且单个调用方取消不中断共享拉取）。成功返回 `200 OK {"updated": bool, "model_count": int, "updated_at": "<RFC3339 UTC>"}` 并记录 `admin action`（`action: "refresh_models"`）审计日志；未配置远程地址时返回 `409 models_refresh_disabled`，上游网络/状态码异常返回 `502 models_upstream_unavailable`，上游内容非法、为空或超长返回 `502 models_upstream_invalid` 且不污染当前生效目录，SQLite 注册等待超时、请求取消或停机排空期间返回 `503 models_refresh_unavailable`（附带 `Retry-After: 1`）。成功后按钮短暂显示“已更新（N）”或“已是最新（N）”并自动恢复，失败时通过内联 `role="alert"` 错误提示展示。

### 管理状态矩阵（未主动退出时）

| 封禁（`disabled`） | 下榜（`ranking_hidden`） | 是否允许上报 | 参榜资格 |
| --- | --- | --- | --- |
| 否 | 否 | 允许 | 按标准规则参榜 |
| 否 | 是 | 允许 | 不参榜 |
| 是 | 否 | 拒绝 | 不参榜 |
| 是 | 是 | 拒绝 | 不参榜 |

- 封禁与下榜标志彼此独立：解封不会自动清除下榜标记；同时被封禁且下榜的席位须先解封，再恢复上榜（封禁期间直接清除 `ranking_hidden` 返回 `409 client_banned`）。
- 客户端[主动退出](integration.zh.md#退出席位withdraw)独立于管理状态：解封与取消下榜均不会清除 `withdrawn`。未被封禁时，用户可用同一 GitHub 账号和 `server_id` 重新注册以恢复原席位；`ranking_hidden` 保持不变。
- **缓存刷新**：管理状态变更、席位退出或恢复提交后，都会通知缓存 worker 提前合并重建全部周期并原子发布。写入成功不等于新缓存已立即可见，界面上的“刷新榜单”按钮也仅重新拉取已发布缓存；构建失败的周期保留旧快照，治理变更须等该周期成功刷新后才反映到该榜单。控制台不提供改分、清数据、删席位或恢复退出席位功能。
- **关闭后台**：移除 `RANKING_ADMIN_CONFIG_FILE` 并重启即可；数据库中的普通管理员和封禁/下榜状态会保留并继续生效。

## 会话安全与 Docker 挂载

- **会话与 CSRF**：服务端内存会话固定 `8h`（上限 `1024` 个活跃会话，满额时淘汰最早到期的旧会话以避免锁死管理员登录；重启后清空）。HTTPS 会话使用 `__Host-ranking_admin`（路径 `/`、无 `Domain`，`HttpOnly`、`SameSite=Strict`、`Secure`）；仅显式启用的本地 HTTP 使用 `ranking_admin`。登录（`POST /v1/admin/session`）要求同源 JSON（容忍省略 `Content-Type` 与未知扩展字段，显式非 JSON 返回 `415`）；登出、管理员账号 `DELETE` 及 `POST /v1/admin/models/refresh` 接口仅需同源校验与 `X-CSRF-Token`，无需携带请求体。客户端 Bearer 凭据不可用于管理登录。
- **登录限流**：每来源每分钟 `5` 次、全站每分钟 `2000` 次（防止外部扫描耗尽全局额度连坐锁死管理员），复用部署的可信代理与 IPv6 `/64` 来源解析规则（与客户端注册限流独立，详见[部署、配置与运维指南](deployment.zh.md#反向代理安全与来源识别)）。
- **HTTPS 与反向代理**：生产环境必须经由列入 `RANKING_TRUSTED_PROXIES` 的受信任 HTTPS 反向代理访问。在可信代理连接下，同源校验自动取 `X-Forwarded-Proto` 逗号分隔的最右值（不区分大小写）、采信合法单值 `X-Forwarded-Host`，并在比对 `Origin` 与目标 Host 时忽略大小写且剥离协议默认端口（`:443` / `:80`）。若开启后台但未配置 `RANKING_TRUSTED_PROXIES`（且未启用本地 HTTP 开关），启动会打印明确告警日志，前端在收到 `https_required` / `same_origin_required` 时也会展示对应的反向代理排查提示。仅本地或容器隔离 HTTP 测试可显式设置 `RANKING_ADMIN_ALLOW_INSECURE_LOCAL_HTTP=true`（仍严格校验 `Origin` 与 `X-CSRF-Token`；切勿对公网开启）。

### Docker 只读挂载示例

容器以 UID/GID `10001:10001` 运行。在宿主机准备好可供 `10001` 读取的文件（例如 `root:10001`、`0640`，且父目录可遍历）并以只读方式挂载，切勿将真实配置打入镜像：

```yaml
volumes:
  - /etc/cpa-ranking/admin.json:/etc/cpa-ranking/admin.json:ro
environment:
  RANKING_ADMIN_CONFIG_FILE: /etc/cpa-ranking/admin.json
```

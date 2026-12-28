---
kind: upgrade-guide
description: Counter 开发入口直接启动 Electron，并使用独立的默认工作区。
---

# Counter 桌面端启动

[English](guide.md) | 中文

## 变更

`dev:counter` 直接启动 Electron，移除浏览器启动参数和原生登录窗口。Flow 接替手动团队开关和共享任务看板。已有团队记录不会自动转为 Flow 任务。

安装版使用 `app.counter.desktop` 和 `counter://open`，已移除内嵌的账号用量与充值窗口。开发版和安装版默认使用不同的数据目录。

原先的 `dev:desktop` 和 `start:desktop` 现在也使用 Counter 的开发目录。单独设置 `DSH_HOME` 不再选择桌面数据目录。Counter 启动脚本写入规范的 `COUNTER_HOME`、`COUNTER_WORKSPACE_ROOT`、`COUNTER_RUNTIME_HOME` 和 `COUNTER_DESKTOP_USER_DATA_DIR`，同时保留 `DSH_HOME` 与 `DSH_DESKTOP_USER_DATA_DIR` 作为旧版别名；规范变量非空时优先读取规范变量。桌面窗口、菜单、本地构建、安装包和已安装的 `dsh` 命令启动器均使用 Counter 产品身份与应用包名称。

## 迁移

1. 沿用原有的 `COUNTER_HOME` 以复用 Host 数据与已登记的工作区。新安装会在该目录下创建 `workspaces/default-workspace`。Counter 不会从 `~/.dsh` 或浏览器配置中复制数据。
2. 运行 `pnpm run dev:counter`，去掉浏览器参数。已有构建时使用 `pnpm run start:counter`。将 `make web` 和 `make dev-web` 改为 `make desktop` 和 `make dev-desktop`，核对工作区路径。
3. 在「设置 → 模型」配置来源。切换前核对待处理的团队任务，之后通过主对话发起委派，在 Flow 管理角色。
4. 将快捷方式改为 `counter://open`，通过模型中心查看来源额度。打包配置改用 Counter 应用 ID 和独立更新源，本地构建无需发布凭据。独立 Host 与 CLI 启动优先使用 `COUNTER_RUNTIME_HOME`，其次是旧版 `DSH_HOME` 别名；Desktop 将其设为 `COUNTER_HOME/runtime`，Electron 配置目录设为 `COUNTER_HOME/desktop-data`。

桌面 Host 会将 `runtime/counter.db` 升级至第 12 版。第 10 版增加复核证据和按任务查询的索引，第 11 版记录任务固定使用的规则版本，第 12 版保存明确声明的规则冲突。现有规则默认没有冲突声明。升级前，Host 会将已提交的 WAL 数据一起保存到独立的 `counter.db.bak-*` 快照。再次打开已升级的数据库会跳过备份。迁移失败时，Host 会回滚本次全部升级步骤。请保留备份直至项目验证完成。若要降级，请先关闭应用，在独立的 Counter 数据目录使用升级前备份的副本。备份之后的变更仍在新版数据库中。

原有验收事件仍可查看。复核任务时，先用 `atlas_query` 的 `task_lookup` 按任务 ID 查询，核验当前要求后，通过 `project_apply_change` 的 `review_task` 提交返回的 `reviewKey` 和验证摘要。仅明确允许固定版本的规则可以按任务保留旧版本。使用 `exclude_task` 时须提供当前版本 `expectedVersion` 和理由。旧豁免只有在存在书面理由和有效绑定版本时才会沿用。

通过 `apply_constraint` 的 `conflictsWith` 指定互斥的已确认规则 ID。省略此字段会沿用上版声明，传入 `[]` 可清除声明。若两条规则同时适用，请在 `task_lookup` 中核对双方版本，修订规则或适用范围后再重试。

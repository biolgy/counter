# Counter 本地发布验收

在仓库根目录运行 `pnpm run verify:counter`，按顺序执行以下三项。任一命令失败时停止。

| 命令 | 验证内容 |
|---|---|
| `pnpm run check:counter` | 编译 Counter UI、项目存储、Web App 和桌面端，按测试目录发现用例。包含数据库迁移回滚、只读目录子进程写入、工作区撤权、跨仓恢复和图标资源检查。 |
| `pnpm run package:counter` | 生成当前平台的本地未签名目录包，验证内置运行时、插件及文档处理。 |
| `pnpm run smoke:counter` | 用临时 COUNTER_HOME 启动成品，检查输入框、Timeline 和 Flow，退出后模拟 v18 附加数据，重启并核对项目身份、旧字段和数据库完整性。需要图形桌面。 |

使用 `pnpm run test:counter:live` 单独执行标记为 @live-cli 的联网用例。依赖本机已登录的 Antigravity 或 OpenCode，可能消耗模型额度。缺少对应可执行程序的用例会跳过。发布记录应列出实际运行的驱动。

图标以 apps/desktop/resources/icon.svg 为源。修改后运行 `pnpm --dir apps/desktop run render:icons`，提交 SVG、PNG、ICNS 和 ICO。macOS 安装包由 Electron Builder 根据 icon-macos.png 生成图标，开发启动器使用 counter.icns。

## 发布范围

本地验收不能替代签名、公证、真实下载隔离、跨平台安装和更新验证。发布前应在对应系统的干净用户账户验证首次登录、第三方 CLI 授权、从上一版升级和卸载重装。使用只读附加仓库时，另需在每个公开支持的 CLI 和系统上检查磁盘差异。没有可用只读沙箱时，受保护的命令应拒绝运行。

## 本轮结果

macOS arm64 本地目录包。140 项常规测试通过，5 项联网测试独立运行，其中 Antigravity Helium Medium 3 项通过，OpenCode 2 项未执行。真实 v18 数据库的临时副本兼容检查通过，保留 5 个项目及 1 条非空工作区关联。另用隔离配置目录验证桌面端全新启动和模拟 v18 重启。打包运行时、离线插件、Office 转换及本机 ad-hoc 签名完整性检查通过。未做 Apple 公证。

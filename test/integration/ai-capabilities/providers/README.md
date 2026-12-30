# 三个可独立加载的工具扩展

每个子目录都是一个独立的桌面扩展，只依赖 AI Studio 拟议的 `aiToolProvider` API 和 Node 内置模块。扩展在启动后注册同名的 `search`，停用时由订阅列表注销。每个工具只接收一个字符串字段 `query`。

| 扩展 ID | 加载前准备 | 示例 query | 实际调用 |
| --- | --- | --- | --- |
| `fixture.provider-http` | 在扩展副本中运行 `node catalog.mjs` 并保持运行 | `studio` | GET 请求发至 `127.0.0.1:46606`，只读本机示例目录 |
| `fixture.provider-sql` | 在扩展副本中用支持 `node:sqlite` 的 Node 运行 `node seed.mjs` | `studio` | 只读打开副本内的 SQLite，绑定参数执行固定 SELECT |
| `fixture.provider-cli` | 本机安装 Git | `git version` | 固定运行 `git --version`，查询词只用于过滤输出 |

把所需子目录复制到临时扩展目录，使用独立用户目录和受信任的空项目启动开发版桌面端。为每个加载的扩展传入 `--enable-proposed-api=<扩展 ID>`。在「技能与连接 → 扩展工具」中按来源选择「每次询问」，再从会话中发起调用。退出后关闭本机目录服务并移除临时副本。

从仓库根目录运行 `node test/integration/ai-capabilities/toolProviders.mjs` 可验证三个示例。测试需要开发版 Electron、已编译的工作台、Node SQLite 和 Git。脚本为每个扩展生成临时副本，自己启动随机端口的回环服务和模拟模型。只有这些副本使用 `trace.js` 记录调用并暂缓返回，以验证取消、超时和注销。审批、调用和审计由实际工作台和扩展宿主执行。报告及截图在 `.build/ai-tool-providers/`。

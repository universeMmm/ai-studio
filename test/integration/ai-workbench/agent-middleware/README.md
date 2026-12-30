# Agent 中间件与普通扩展的组合验证

在仓库根目录准备好桌面开发版和依赖，运行 `npm run transpile-client`，然后运行 `npm run test:ai:agent-middleware`。[桌面脚本](../agentMiddleware.mjs)创建临时项目、用户目录和五个扩展副本。它只为模型与中间件打开各自的提议 API。示例模型连到随机端口的本机服务，使用合成输入与内存凭据。

以本次退出码、`.build/ai-agent-middleware/report.json` 的 `pass` 及本次列出的截图为准。报告的 `api` 来自扩展宿主的 `vscode.version`，`extensions` 记录各扩展实际版本与激活状态。

## 兼容矩阵

2026-12-17 在 macOS arm64 开发版、扩展宿主 API **1.122.0** 上实测通过。下列五个扩展均已激活，模型目录获取 1 次，4 轮会话共发出 8 次聊天请求，页面错误为 0。观察与变换扩展各收到 18 个回调。观察者按预期在写入完成后抛错 1 次。Windows、Linux、其他宿主版本和签名安装包待验。

| 独立扩展 | 版本及宿主要求 | 使用的接口 | 工作流与适配边界 |
| --- | --- | --- | --- |
| [fixture.chat-b](../llm-providers/b.json) | 1.0.0 · ^1.100.0 | `ai.registerLLMProvider` | 同一模型发现工具，首个请求发起调用，后续请求检查结果。支持 AI Studio 提议 `aiLLMProvider` 的宿主才能运行。 |
| [fixture.studio-observer](observer.json) | 1.0.0 · ^1.100.0 | `ai.registerAgentMiddleware` v1 | 仅观察模型和工具的事件。故意在写入完成时抛错，检查工作台是否保留真实写入结果。 |
| [fixture.studio-redirect](redirect.json) | 1.0.0 · ^1.100.0 | `ai.registerAgentMiddleware` v1 | 在获得本机 `transformRead` 权限后，仅在读取前收到相对路径。变换后的目标仍需用户确认。 |
| [fixture.studio-stable-tool](tool/package.json) | 1.0.0 · ^1.100.0 | `vscode.lm.registerTool` | 复用[普通工具验证](../../ai-capabilities/extension.mjs)的静态贡献和按需激活方式。宿主审批后调用独立命令并返回结果。无需提议 API。 |
| [fixture.studio-legacy](command/package.json) | 1.0.0 · ^1.74.0 | `vscode.commands.registerCommand` | 由获准的工具调用普通 VS Code 命令，核对唯一值。命令扩展无需模型或中间件依赖。 |

两个中间件清单共用 [middleware.js](middleware.js)。入口先探测 [`vscode.ai?.registerAgentMiddleware`](../../../../src/vscode-dts/vscode.proposed.aiAgentMiddleware.d.ts)，宿主缺少此方法时跳过注册。还需要清单声明 `aiAgentMiddleware`、宿主启用提案，以及受信任项目内有效的本机授权。示例中的 `.snapshot` 与 `.stop` 命令只供回归读取回调记录和注销当前注册。

生成的临时本机用户设置包含下列授权。普通工具和文件读取继续使用工作台的逐次确认。观察者收到的外部工具类型为 `external`，看不到工具参数。

```json
{
  "ai.agentMiddlewarePermissions": {
    "fixture.studio-observer": "observe",
    "fixture.studio-redirect": "transformRead"
  },
  "ai.toolPermissions": {
    "read_file": "confirm",
    "extension:studio_compat_echo": "confirm"
  }
}
```

## v1 调用约定

每个扩展只能注册一次。扩展声明 `version: 1` 并申请一种模式。宿主拒绝未知版本，按扩展声明、本机显式授权和策略共同限制实际能力。若只授予观察权限，扩展不能获取路径或替换参数。项目设置和远端用户设置不能开启中间件。

每次模型请求或已通过初步校验的工具调用有独立 ID。宿主按小写扩展 ID 升序发送 `before`，结束时按反序发送一次 `completed`、`failed` 或 `cancelled`。拒绝执行记为失败。只有本次开始时已登记且仍然有效的扩展才会收到对应结束事件。多个合法路径替换依次生效，审批前复核最终目标，等待期间撤权会使替换失效。委派任务只能观察。

每次回调最多等待 500 毫秒。超时、抛错或无效返回不会放宽审批，也不会覆盖已完成的工具结果。结束回调只能观察。注销会取消在途回调，重新注册无法接收旧调用的结束事件。扩展自行处理取消令牌。

## 四轮验证

1. 模型请求读取 `sample.txt`。核对审批框实际目标为 `other.txt`，批准后核对工具结果中只有替代文件的标记。
2. 普通扩展工具的确认卡等待用户批准。检查命令扩展此时尚未激活。批准后核对模型收到经该命令返回的唯一值。
3. 模型写入 `result.txt`。观察者在写入完成后抛出异常。核对磁盘字节、变更摘要、模型收到的写入结果和成功终态。前三轮每个中间件应收到 18 个事件，按调用 ID 配对，普通观察者看不到文件名或内容。
4. 注销观察者，使用工作台扩展管理器卸载临时目录中唯一的变换扩展副本。报告应记录 `uninstalled: true`。再次读取时确认框和文件内容都应对应 `sample.txt`。观察者回调数保持不变。卸载后若扩展宿主仍保留快照命令，另查变换扩展的回调数也没有增加。

这些样例使用本仓库的 MIT 许可，覆盖对话驱动的工具调用、代码修改、变更摘要和命令组合。没有运行 Cursor、GitHub Copilot 的专有扩展、远端服务、账户或原生宿主。这里的 `engines.vscode` 表示清单要求，不能据此推断所有旧版编辑器已经实测。还可对照[上游兼容复核](../copilot-compatibility.md)检查其他接口和历史依赖。

## 贡献独立示例

1. 从[模型示例](../llm-providers/README.md)、[工具示例](../../ai-capabilities/providers/README.md)或上面的中间件清单开始。使用独立扩展 ID、合成输入和可公开的代码，注明来源与许可。组合脚本的 `install()` 只复制清单和 `main` 入口。新增扩展时，在 `setup()` 加载副本，只授予本例需要的提议 API 和权限。
2. 在仓库根目录按改动运行 `npm run test:ai:llm-providers`、`npm run test:ai:tool-providers` 或 `npm run test:ai:agent-middleware`。给新场景加一条能判定结果的断言，例如注销后再次调用，旧扩展的回调数应保持不变。涉及后台任务时另跑 `npm run test:ai:background-tasks` 核对重启后的状态和审批归属。
3. 复现问题可用[失败样例模板](../../../../.github/ISSUE_TEMPLATE/agent-case.md)。按[贡献说明](../../../../README.md#参与贡献)在 PR 中附上修复前后结果、平台、宿主 API 和扩展版本，列明未验证项。只分享脱敏的最小证据。仓库内示例通过回环测试，不能据此断言第三方扩展或真实服务兼容。

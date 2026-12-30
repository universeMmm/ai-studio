# B7 · Copilot 迁移与扩展兼容复核

**当前结论**　桌面默认路径已接入 AI Studio。静态依赖检查通过，macOS arm64 开发版报告记录了干净首启、默认参与者、旧入口、读文件和真实扩展工具调用。**上游 Node 全量测试在加载旧宿主用例时中断。** 手工项和宿主进程仍需补验。此清单不作安装包、签名或跨平台发布结论。

按[历史设计](../../../docs/superpowers/specs/2026-07-02-remove-copilot-dependencies-design.md)和[原计划第 1–24 项](../../../docs/superpowers/plans/2026-07-02-remove-copilot-dependencies-plan.md)核对。下文的「已迁移」指已核对源码接线，「保留兼容」指仍有调用方需要的接口或标识，「旧实现」指仍引用旧约定的分支或测试。运行记录单列，历史清单中的预期名称与勾选状态不作为本轮结果。

## L1–L6 对照表

| 层次与任务 | 判定 | 可复核的实现及边界 |
| --- | --- | --- |
| L1 · 1–12，依赖和构建 | 已迁移 | [根清单](../../../package.json)与[锁文件](../../../package-lock.json)移除了 `@github/copilot`、`@github/copilot-sdk` 及其平台包，根脚本没有 `copilot:setup`、`copilot:get_token`。核对 `build/npm/{dirs,postinstall}.ts`、`build/{filters,hygiene}.ts`、`build/.moduleignore`、`build/lib/extensions.ts`、`build/gulpfile.{extensions,vscode,reh}.ts`。旧的内置扩展打包、ripgrep 垫片、Azure 下载步骤、`build/lib/copilot.ts` 与 `build/copilot-migrate-pr.ts` 已移除。 |
| L1 · 13，编译和宿主 | 保留兼容，旧测试仍有依赖 | [桌面编译过滤器](../../../build/lib/compilation.ts)和[类型检查根文件](../../../src/tsconfig.json)隔离 Agent Host 的实现。[开关](../../../src/vs/platform/agentHost/common/agentService.ts)的 `isAgentHostEnabled` 返回 `false`。保留协议、附件元数据及上游测试，例如 [copilotAgent.test.ts](../../../src/vs/platform/agentHost/test/node/copilotAgent.test.ts) 仍从旧 SDK 导入类型。编译和完整上游测试分开记录。 |
| L2 · 14，产品配置 | 桌面已迁移，另有旧兜底 | [product.json](../../../product.json) 的 `defaultChatAgent.extensionId` 和默认提供方 ID 为 `ai-studio`，名称为 AI Studio。`chatExtensionId`、`providerExtensionId`、订阅及令牌地址为空，`providerScopes` 和自动更新内建扩展列表为空。[聊天入口](../../../src/vs/workbench/contrib/chat/browser/chat.shared.contribution.ts)只在 `chatExtensionId` 非空时注册安装引导。`ai-studio.chat` 是内建参与者 ID。[product.ts](../../../src/vs/platform/product/common/product.ts) 在 Web 或未知环境缺少注入配置时仍有 GitHub 默认值，该分支待单独验证。 |
| L3 · 15–16，模型与上下文 | 已迁移，保留旧协议字段 | [languageModels.ts](../../../src/vs/workbench/contrib/chat/common/languageModels.ts) 中 `AI_STUDIO_VENDOR_ID = 'ai-studio'`。[chatEntitlementService.ts](../../../src/vs/workbench/services/chat/common/chatEntitlementService.ts) 使用 `aiStudio.clientByokEnabled`、`aiStudio.hasByokModels` 和 AI Studio 方案文案，仍解析 `copilot_plan`、`copilotTrackingId` 等上游字段。字段存在不能证明触发了订阅请求。 |
| L4 · 17–20，聊天显示与安装引导 | 已迁移，保留部分旧标识 | [聊天列表](../../../src/vs/workbench/contrib/chat/browser/widget/chatListRenderer.ts) 内部常量 `COPILOT_USERNAME` 的值为 AI Studio。[聊天组件](../../../src/vs/workbench/contrib/chat/browser/widget/chatWidget.ts)使用 `@ai-studio `，与[快速聊天](../../../src/vs/workbench/contrib/chat/browser/widgetHosts/chatQuick.ts)均按提供方显示条款文案。[安装引导](../../../src/vs/workbench/contrib/chat/browser/chatSetup/chatSetupProviders.ts)取提供方名称和 `ai_studio_` 工具前缀，仍保留部分 `copilot` 代码操作分类。欢迎页和未配置模型时的实际文案需看桌面。 |
| L4 · 21–22，命令与设置 | 已迁移，保留旧会话格式 | [Electron 聊天贡献](../../../src/vs/workbench/contrib/chat/electron-browser/chat.contribution.ts)已无原计划中的 `copilotcli` 分支。不要据此推断新增了 `aiStudioCli`。[调试服务](../../../src/vs/workbench/contrib/chat/common/chatDebugServiceImpl.ts)仍识别 `copilotcli`，[钩子映射](../../../src/vs/workbench/contrib/chat/common/promptSyntax/hookCopilotCliCompat.ts)保留旧名称。命令和设置的实际去向见下表。 |
| L5 · 23–24，默认 Agent | 已迁移，按场景复验 | [工作台入口](../../../src/vs/workbench/workbench.common.main.ts)导入[内建参与者](../../../src/vs/workbench/contrib/aiChat/browser/aiStudioChatAgent.ts)，在 `BlockRestore` 注册数据和实现，`isDefault` 与 `isCore` 都为真。声明 Chat、EditorInline、Terminal 三个位置和 Agent、Ask、Edit 三种模式。[选择逻辑](../../../src/vs/workbench/contrib/chat/common/participants/chatAgents.ts)优先匹配已激活的非核心默认参与者，故应分开记录干净配置和装有扩展的结果。 |
| L6 · 暂缓改名 | 保留公共扩展兼容 | [稳定 API](../../../src/vscode-dts/vscode.d.ts)保留 `vscode.lm`、`LanguageModelToolResult`、`LanguageModelChatProvider`，文档里的 `copilot` 是 vendor 示例。[chatDebug 提案](../../../src/vscode-dts/vscode.proposed.chatDebug.d.ts)保留 `copilotUsageNanoAiu`，[languageModelProxy 提案](../../../src/vscode-dts/vscode.proposed.languageModelProxy.d.ts)仍有旧扩展说明。提案的授权与可用性另验，不能由稳定工具 API 的成功推断。 |

### 命令、设置与旧标识

| 原入口或名称 | 现在的行为与核对点 |
| --- | --- |
| 打开、聚焦、新建聊天 | [aiCommands.ts](../../../src/vs/workbench/contrib/aiChat/browser/aiCommands.ts) 注册 `ai.chat.open`、`ai.chat.new`。[旧容器和视图 ID](../../../src/vs/workbench/contrib/chat/browser/chat.ts) 结合 [CHAT_PROVIDER_ID](../../../src/vs/workbench/contrib/chat/common/participants/chatParticipantContribTypes.ts) 得到 `workbench.panel.chat`、`workbench.panel.chat.view.ai-studio.open` 和 `workbench.panel.chat.view.ai-studio.focus`。三者应复用当前会话，`preserveFocus` 应保留原焦点。另测 `workbench.action.openChat` 与 `workbench.action.chat.newChat`。 |
| 模型与设置 | `ai.settings` 转到 `chat.modelConfiguration.open`，`aiStudio.settings.open` 打开[产品设置](../../../src/vs/workbench/contrib/studioShell/browser/studioSettingsEditor.ts)。[基础和高级模式](../../../src/vs/workbench/common/studioMode.ts)由 `aiStudio.advancedMode` 控制。完整设置检索 `ai.modelId`、`ai.modelName`、`ai.completion.enabled`、`ai.commandApproval` 和 `ai.index.enabled`，逐项对照[配置注册](../../../src/vs/platform/ai/common/aiConfiguration.ts)。 |
| 原 `github.copilot.*` 的 `chat.quotaExceeded`、`completions.quotaExceeded` | 产品桥接键为空，工作台仍有 `chatQuotaExceeded`、`completionsQuotaExceeded` 上下文键。上下文键不等同于用户设置。 |
| 原前缀下的 `open.walkthrough`、`toggleStatusMenu`、`refreshToken`、`git.generateCommitMessage`、`git.resolveMergeConflicts` | `product.json` 对应的五个命令字段为空。原计划建议的同后缀 `aiStudio.*` 别名未见注册。保留的输出通道名与 `aiStudio.debug.extensionState` 是配置引用，未验证命令可执行。 |
| 原前缀下的 `advanced`、`enable`、`nextEditSuggestions.enabled` | 对应产品字段为空。当前行内补全显式开关为 `ai.completion.enabled`，不应承诺自动迁移旧值。[设置布局](../../../src/vs/workbench/contrib/preferences/browser/settingsLayout.ts)仍列出 `GitHub.copilot-chat.manageExtension` 候选项，需区分候选、实际注册和第三方扩展贡献。 |
| 扩展身份、工具与旧项目文件 | [扩展参与者](../../../src/vs/workbench/api/common/extHostChatAgents2.ts)仍识别 `github.copilot` 前缀，[旧工具 ID](../../../src/vs/workbench/contrib/chat/common/tools/copilotToolIds.ts)保留 `copilot_readFile`，聊天列表仍识别 `copilot_askQuestions`。[指令发现](../../../src/vs/workbench/contrib/chat/common/promptSyntax/service/promptsServiceImpl.ts)仍可查找 `.github/copilot-instructions.md`。应按调用方复核，不能用全文零命中代替验收。 |

### 模型别名、npm 依赖和公共扩展 API

- [Claude 提示文件](../../../src/vs/workbench/contrib/chat/common/promptSyntax/languageProviders/promptFileAttributes.ts)将特定别名映射为带供应商的名称，例如 `sonnet` 映射为 `Claude Sonnet 4.5 (ai-studio)`。[模型查找](../../../src/vs/workbench/contrib/chat/common/languageModels.ts)的 `matchesQualifiedName` 精确比较「名称 (供应商)」，仅 `ai-studio` 另接受完全相同的裸名称。`lookupLanguageModelByQualifiedName` 还要求缓存中有匹配项。任意自定义显示名、不同供应商的同名模型或旧的 `(copilot)` 后缀不会自动成为别名。
- 根依赖 `@vscode/copilot-api` 声明为 `^0.4.0`，锁定 `0.4.0`。这个 npm 包带 JavaScript 实现。[本地补充声明](../../../src/typings/copilot-api.d.ts)为 NodeNext 解析提供类型子集。仓库中 [Claude Agent 测试](../../../src/vs/platform/agentHost/test/node/claudeAgent.test.ts)和 [代理测试](../../../src/vs/platform/agentHost/test/node/claudeProxyService.test.ts)使用 `import type { CCAModel }`。保留依赖、声明与类型导入均不能单独证明运行时加载了该包。
- 普通扩展通过 VS Code 扩展宿主使用 [工具桥接](../../../src/vs/workbench/api/common/extHostLanguageModelTools.ts)和[模型桥接](../../../src/vs/workbench/api/common/extHostLanguageModels.ts)。兼容样例调用 `vscode.lm.registerTool`，无需激活旧 Agent Host。若考虑把旧源码提取为扩展，先确认具体调用方和许可，再评估协议版本、激活事件、模型凭据与工作区信任、取消与注销、各平台打包及升级成本。采用前需证明卸载可恢复默认路径、未启用时无宿主启动、现有扩展仍可调用，并复跑下列检查。

## 证据与复现

下列命令从仓库根目录执行。使用 `.nvmrc` 对应 Node 和项目依赖。保留提交、工作树改动、操作系统与架构、命令退出码和实际测试数。报告路径均相对仓库根目录，重新运行会更新本地证据。

| 证据 | 已观察到的范围 | 仍需验证 |
| --- | --- | --- |
| [边界脚本](../../../scripts/check-ai-boundaries.mjs) | 本次只读执行 `node scripts/check-ai-boundaries.mjs` 退出码 0，基于 `e36da83` 的工作树遍历 4,003 个源码模块。检查根锁文件、构建引用、类型检查根文件及从 `src/main.ts`、`workbench.desktop.main.ts` 出发的静态运行时图。 | 图遍历覆盖字面量导入等静态路径。进程启动、动态扩展激活与实际网络请求需独立观察。模块数仅供定位。 |
| [干净桌面](compatibility.mjs) | `.build/ai-compatibility/report.json` 记录 macOS arm64 开发版四组检查，模型请求与页面错误均为 0。Chat 位置 Ask、Edit、Agent 的默认 ID 都是 `ai-studio.chat`。从文件编辑器按 ⌘L，在输入草稿后再按一次，均命中 `ai.chat.open`。第二次按键和三个旧视图命令均保留会话及草稿。基础模式隐藏状态栏，高级模式由「配置模型」切到离线模型 ID 再到显示名，完整设置搜到 `ai.completion.enabled`。同目录保留 `welcome.png`、`status.png`、`settings.png`。 | 脚本直接更改离线模型设置，未发起推理。仍需覆盖其余旧设置搜索和其他平台。 |
| [工作台旅程](run.mjs) | 已有 `.build/ai-workbench/report.json` 记录 macOS arm64 的模型探测、`paging.ts` 真实 `read_file`、工具结果回送与可见回答，模型使用本机回环夹具。 | 干净窗口默认参与者 ID、所有工具和其他聊天位置。 |
| [扩展样例](../ai-capabilities/extension.mjs) | 已有 `.build/ai-capabilities/extension-report.json` 记录 macOS arm64 的 `pass=true`。扩展 `fixture.studio-extension-check` 的目录阶段激活、准备和调用均为 0，退出时累计为 1、3、2。样例通过真实扩展宿主写入调用记录，工具二次确认被拒绝时只准备、未调用。 | 旧宿主未出现的进程证据，独立模型提供方注册、停用及提案 API。样例不调用 Copilot 服务。 |
| 旧入口 | 已有 `.build/ui-redesign/chat-host-routing-report.json` 中 `globalAndLegacyCommandsReuseSession` 与 `explicitNewCommandsRemainNew` 均为真。 | 这些已有报告未绑定本次工作树，需在相同提交、平台及新配置复跑。 |

```sh
node scripts/check-ai-boundaries.mjs
rg -n -i 'github\.copilot|@github/copilot|@vscode/copilot-api|copilotcli' src package.json package-lock.json product.json
rg -n -i 'copilot|downloadCopilotVsix' build -g '*.ts' -g '*.yml' -g '.moduleignore'
npm run check:ai
npm run compile
npm run transpile-client
npm run test-node
npm run test:ai:compatibility
npm run test:ai:workbench
npm run test:ai:extensions
```

搜索无匹配时 `rg` 退出码为 1。[边界单测](../../unit/ai/agentHostBoundary.test.ts)中强开配置仍停用、远程元数据不查找提供者、反馈附件拒绝畸形字段三项均在 `.build/phase-01/s11-ai-full.log` 中通过。`npm run check:ai` 覆盖项目回归，完整上游 Node 结果另记。

### 上游 Node 结果与失败归属

[运行器](../../unit/node/index.js)默认扫描 `out/**/test/**/*.test.js` 并使用自己的排除列表。桌面 Gulp 编译会过滤 `test` 目录。复核上游用例前用 [transpile-client](../../../build/next/index.ts) 刷新含测试的开发产物，核对输出目录和加载数，避免只跑到 Loader 或混用旧编译结果。`.build/phase-01/s11-build1.log` 记录了这一步转译，转译本身不证明旧宿主被激活。

| 运行范围 | 实际结果与证据 |
| --- | --- |
| 全量 `npm run test-node` | `.build/phase-01/s11-node1.log` 和 `.build/phase-01/s11-node2.log` 均记录加载[旧 OTLP 测试](../../../src/vs/platform/agentHost/test/common/otlpLogEmitter.test.ts)失败。[剥离后的占位模块](../../../src/vs/platform/agentHost/common/otlp/otlpLogEmitter.ts)没有导出 `iterateOtlpLogRecords`，ESM 在运行测试前即中断。归属为保留的旧宿主测试与占位实现不匹配，无法推定其余测试结果。 |
| Chat common 定向首轮 | `.build/phase-01/s11-chat-node.log` 记录 1,203 通过、1 待处理、3 失败。待处理项是移除当前外部 harness 后回退至第一个 harness。三项失败分别为 [ChatModeService](../../../src/vs/workbench/contrib/chat/test/common/chatModeService.test.ts) 的「问答」与 `Ask`、[响应文本](../../../src/vs/workbench/contrib/chat/test/common/model/chatModel.test.ts) 中失败的终端调用显示 `Failed` 与旧预期 `Completed`、[Claude 配置映射](../../../src/vs/workbench/contrib/chat/test/common/promptSyntax/service/promptsService.test.ts) 中 `ai-studio` 与旧供应商 `copilot`。 |
| Chat common 定向复跑 | 对齐本地文案、终端失败显示和供应商预期后，`.build/phase-01/s11-chat-node2.log` 记录 1,208 通过、1 待处理、0 失败，包含[模型别名正反例](../../../src/vs/workbench/contrib/chat/test/common/languageModels.test.ts)。本次仅覆盖聊天公共模块，上述全量加载问题仍存在。 |

**12 月 16 日复验**　增加嵌套来源与引用范围检查后，`.build/phase-01/s14-last-common.log` 记录 Chat common 1,213 通过、1 待处理。`.build/phase-01/s14-full.log` 记录 4,005 个模块的依赖检查、类型检查和 1,069 项 AI 测试通过。独立执行全量 Node 仍在加载同一 OTLP 测试时中断，见 `.build/phase-01/s14-node-all.log`。

定向复跑保留初始失败记录，分别核实本地化、失败状态和供应商匹配，再独立复跑全量。勿用启用旧宿主、跳过整个测试目录或伪造导出的方式消除失败。

```sh
npm run test-node -- --runGlob 'vs/workbench/contrib/chat/test/common/**/*.test.js'
npm run test-node -- --run src/vs/platform/agentHost/test/common/otlpLogEmitter.test.ts
```

## 干净开发版桌面手工复核清单

下列勾选框只记录手工结果，自动覆盖范围见上表。每轮使用临时空用户目录、空扩展目录及只含合成文件的本地工作区。可复用 [launchDesktop](../ai-index/desktop.mjs) 或通过 `./scripts/code.sh` 的 `--user-data-dir`、`--extensions-dir` 指定不同目录。Windows 使用 `scripts/code.bat`。先测空配置，再单独运行扩展样例。模型仅连接测试用回环服务，不记录密钥、原始提示或本机绝对路径。

- [ ] **键盘和旧命令。** 从普通代码编辑器按 Windows/Linux 的 Ctrl+L 或 macOS 的 ⌘L，在已有草稿的聊天中再按一次。确认两次都命中 `ai.chat.open`，核对会话 ID、草稿与焦点。逐条调用表内旧命令后，检查[新会话命令](../../../src/vs/workbench/contrib/chat/browser/actions/chatNewActions.ts)仍可用 Ctrl+N 或 ⌘N 触发。macOS 另保留 Control+L 新建会话。
- [ ] **默认参与者和宿主。** 记录 `IChatAgentService.getDefaultAgent` 在 Chat、EditorInline、Terminal 的结果和实际回复参与者 ID，核对 `ai-studio.chat`。保存启动、读文件前后及扩展样例调用后的扩展激活列表和进程类型，区分普通 Extension Host 与旧 Agent Host。干净首启不应弹出安装 Copilot 或 GitHub 登录引导。
- [ ] **欢迎和品牌。** 检查无模型首页、快速聊天、已配置后首条回复及重开历史。核对用户可见名称、条款链接和设置入口，无意外 Copilot 引导或空链接。记录语言与截图。
- [ ] **状态栏模型。** [基础模式](../../../src/vs/workbench/contrib/studioShell/browser/studioShell.contribution.ts)默认隐藏状态栏。记下默认可见性，切换高级模式，必要时运行 `workbench.action.toggleStatusbarVisibility`。检查 [ai.statusBar](../../../src/vs/workbench/contrib/aiStatusBar/browser/aiStatusBar.contribution.ts) 未配置时显示「配置模型」，配置后空闲显示模型名，运行中显示任务状态。切换模型后核对名称、无障碍标签和点击去向。
- [ ] **设置搜索。** 在高级模式打开完整设置，逐项用 `@id:ai.completion.enabled` 等精确查找，再搜索 `github.copilot` 和旧完整键，记录实际结果及贡献者。另测安装样例后的差异。
- [ ] **工具和扩展。** 回放读文件任务并核对模型收到的工具结果。用 `git show 499704b:src/vs/platform/ai/common/aiTools.ts` 可复核历史九项，包括 `read_file`、`write_file`、`edit_file`、`search_content`、`search_files`、`search_pattern`、`run_command`、`list_directory`、`read_lints`。对照[当前目录](../../../src/vs/platform/ai/common/aiTools.ts)另记 `delete_file`、`web_fetch`、`web_search` 的可用性与策略，区分未提供、拒绝和已执行。再核对扩展样例激活、准备、调用计数及退出清理，单独验证 `vscode.lm.registerLanguageModelChatProvider` 注册、选择、调用、释放。
- [ ] **上游回归。** 附上同一工作树的编译、边界、`npm run test-node` 和桌面结果。未跑的平台和手工步骤继续标记待验，失败保留复现入口及归属。

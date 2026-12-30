# 工作区增量索引桌面回归

Windows、Linux、macOS 共用同一个入口，直接启动开发版 Electron。先安装完整桌面依赖并编译，再执行：

```sh
npm run compile
npm run electron
npm run test:ai:index
```

测试使用 Playwright 启动真实 Electron 工作台、临时用户配置和 1000 文件的临时工作区，只连接本机 HTTP Embedding fixture，使用合成密钥和两维向量。退出后清理临时文件，不需要真实模型账号。不能与 `npm run compile` 同时执行，因为编译会重新生成工作台文件。

当前有 21 项桌面检查。

- 真实工作台：关闭时零请求、跨文件批量构建、未变更扫描零请求、监听修改及新增/重命名/目录删除、IndexedDB 重启复用、取消实际 HTTP 请求、恢复、开关与变更补偿、文件数上限。
- 路径差异：工作区及文件名包含中文/空格、精确 include 规则的关键词回退、仅大小写变化的重命名。
- 在双根工作区中，给 `**/*.js` 配置 `{ "when": "$(basename).ts" }`，依次核对首次建立、添加、改名、`search.exclude` 关闭与重新启用规则、删除。报告的 `siblingComparisons` 逐次给出工作台文件搜索、索引的相对路径及新增向量输入数量。另一个根的同名文件应始终可查。
- 原生模块：Electron ABI 下直接加载 SQLite 和 Parcel watcher 并实际读写/监听，执行内置 ripgrep。模块加载失败会失败，不能以纯内存回退通过。
- 资源与取消：512 个 3072 维 SQLite 条目的持久化/重载/取消/恢复、等待关闭后立即删除数据库目录、取消长命令及其后代进程、命令超时、调用者取消混合检索。

常规 CI 的取消门槛考虑托管机器调度抖动：HTTP 请求断开 < 1500 ms，查询/SQLite 重载取消 < 1000 ms，子进程树停止和 100 ms 命令超时总响应 < 2000 ms；报告记录实测值。十万文件压力测试继续使用更严格的性能门槛。

Linux 需要原生构建依赖和可用的显示服务；无桌面环境时使用 `xvfb-run -a npm run test:ai:index`。Windows 需要 Visual Studio 2022 C++/Spectre 工具链。原生模块必须使用本仓库 `.npmrc` 的 Electron target 编译，不要复用另一平台或普通 Node ABI 的 `node_modules`。CI 的系统依赖依据 [VS Code 贡献指南](https://github.com/microsoft/vscode/wiki/How-to-Contribute) 和 [Windows runner 镜像清单](https://github.com/actions/runner-images/blob/main/images/windows/Windows2022-Readme.md)。

报告写入 `.build/ui-redesign/studio-index-runtime-report.json`，记录平台、架构、Electron/Node/模块 ABI、CI commit/run ID、检查结果和耗时。GitHub Actions 为 Ubuntu 22.04、macOS 15、Windows 2022 分别执行完整安装、编译、Electron 准备及该测试，报告分别上传为 `ai-desktop-report-<runner>`。2026-11-09 提交 `8a45038` 的[托管 CI 六项任务全部通过](https://github.com/universeMmm/ai-studio/actions/runs/42574093326)：三平台各 20 项索引检查通过，报告中的提交号、平台和 ABI 已逐份核对；macOS 另通过 10 项技能/MCP 检查。本机存档为 `.build/ai-index-ci/42574093326/`。

索引专项使用 `npm run test:ai:index:unit`，完整 AI 回归使用 `npm run check:ai`。覆盖事件合并、多根工作区、mtime/hash 跳过、取消与恢复、排除规则、请求限速、错误重试、响应顺序和 IPC 取消。条件排除还覆盖了监听期间向量请求迟到、重启后重新枚举同目录文件、绝对路径及目录通配规则。

十万真实文件、1536/3072 维向量的内存、检索与取消压测使用 `npm run test:ai:index:stress`。方法、门槛和按需 CI 参数见 [压力测试说明](stress/README.md)。

2026-11-09 最终验证提交 `1b5f1f8` 的[托管 CI 六项任务全部通过](https://github.com/universeMmm/ai-studio/actions/runs/42595379893)：三平台各 20 项常规桌面索引检查及四组十万级压测（每平台 32 项检查），macOS 另通过 10 项技能/MCP 检查。Ubuntu/macOS 核心各 304 项 AI 回归、Windows 37 项索引专项通过。完整压测同时核验全文快照搜索、内存预算与释放、查询/扫描/重载取消和取消后的恢复；详细指标见[压测结果](stress/README.md)。

## D5 · 可选的语法分块

在本机用户设置开启 `ai.index.syntaxChunks`，对 TypeScript、JavaScript、TSX 和 JSX 生效。索引仍需独立启用。编辑后只重新解析变动的文件。解析出错、语法不完整、超时及其他语言使用原有分块。切换设置后会按版本替换相关文件的索引，使用远程向量模型时可能增加请求及计费。默认关闭。

运行 `npm run transpile-client` 后执行 `npm run test:ai:index:syntax`。查看 `.build/ai-index-syntax/report.json`，核对两个新配置的冷建、原版本升级、无修改重载和编辑后跳转。以 TypeScript 编译器独立标注仓库源码范围。先比较短语和声明首行，再比较去除外围空白的正文与严格起止行，避免把多出的一个空行也算成检索失败。长函数只要求命中预算内的目标段落。

本机 macOS arm64 开发版在 26 个样本中，首位正文范围匹配由 13 增至 25，首位短语命中均为 26。8 份文件的分块从 70 增至 140，文档请求从 6 增至 11。此处使用回环模型与合成的 1536 维短语向量，实际经过桌面索引、检索和打开选区。一次冷建共享操作系统文件缓存，不适合推算更大项目的耗时或通用语义检索质量。

## D8 · 按语言选择向量模型

在本机用户设置中配置 `ai.index.embeddingRoutes`。未配置的语言继续使用默认向量模型。以下示例假设当前连接已经授权使用对应的 OpenAI 兼容地址，另有已注册且支持向量的示例扩展。请用实际模型、扩展标识和维度替换示例值。

```json
{
  "ai.index.embeddingRoutes": {
    "typescript": {
      "provider": "openai",
      "endpoint": "https://example.invalid/v1",
      "model": "code-ts",
      "dimensions": 1536
    },
    "python": {
      "provider": "extension",
      "endpoint": "ai.fixture.provider.chat/local",
      "model": "code-python"
    }
  }
}
```

- 仅接受本机用户设置或策略。项目和远程工作区不能选择向量接收方。代码片段及搜索词会送往所选提供方。OpenAI 兼容地址须完整匹配已授权连接。扩展需要当前已注册模型和向量能力。不要在设置中填写凭据。
- 语言按索引器支持的后缀映射识别，`.ts`、`.cts`、`.mts` 使用 `typescript`，`.tsx` 使用 `typescriptreact`，`.js`、`.mjs`、`.cjs` 使用 `javascript`，`.jsx` 使用 `javascriptreact`，`.py` 使用 `python`。无后缀的文件使用 `plaintext`。只读 URI 来源继续在本机做关键词搜索。
- `dimensions` 可省略。记录的向量长度、端点指纹、提供方、模型和分块版本决定可复用范围。一次搜索在同一向量空间只请求一次查询向量。合并不同空间时使用各自的排名。配置或返回维度不符时，保留该文件最后提交的版本并提供关键词检索，其他语言照常工作。恢复后在「本轮输入 → 代码索引」中选择「更新索引」。

`npm run test:ai:index:unit` 覆盖两个提供方、同维度不同模型、撤回与重试、跨根去重、索引加速器及失败回退。`npm run test:ai:index:routes` 使用开发版 Electron、真实模型服务和 IndexedDB，以本机 HTTP 合成两种不同维度的模型，检查切换、503、关键词、键盘恢复和重启复用。报告与截图写入 `.build/ai-index-routes/`。桌面结果只覆盖回环服务，真实外部模型质量另验。

## D2 · 远程与只读虚拟工作区

### 操作与边界

打开工作区后，点击标题栏的「变更」，在「任务详情」选择「本轮输入」并找到「代码索引」。也可以从命令面板选择「打开任务详情」。无需先发送任务。开启索引后，每个非本地来源分别显示文件数、更新时间和可用操作。

- 用来源旁的放大镜输入关键词，在结果中选择文件和行号。搜索区分大小写，空白分隔的多个词匹配其中任意一个，最多显示 50 项。点击或按 Enter 会通过命中原始 URI 打开编辑器并定位到对应行。
- 用来源旁的刷新按钮更新单个目录。提供方发出事件时，已知文件修改只重读变化文件，新增、删除和重命名会重新枚举该根。没有可靠监听时，编辑后请手动刷新。「已接收文件变化」仅表示收到过通知。
- 命令面板的「更新或继续工作区索引」和「取消工作区索引」分别对应 `ai.reindex`、`ai.index.cancel`。取消或读取失败时保留上一次成功快照。若显示「来源不可用」，可继续查找快照中的文件及行号。恢复连接并刷新成功后再打开文件。

[提供方索引](../../../src/vs/platform/ai/browser/indexUriSource.ts) 用 URI 的 scheme、authority 和工作区根隔离内存快照，直接使用文件提供方枚举和读取。该来源只在当前窗口做关键词检索，索引过程不请求模型向量，也不自动把命中正文加入 Agent 上下文。关闭索引、移除根或关闭窗口会丢弃相应快照。修改索引或排除设置会按新规则重建。普通 `file` 工作区仍使用本地混合检索。

提供方需要支持目录枚举、文件状态和读取。目录名含敏感路径、带查询参数或片段的根会被拒绝。过滤遵循 `ai.index.include`、`ai.index.exclude`、`files.exclude` 和 `search.exclude`，包括同目录 `when` 条件。此路径不调用本机 `rg`，不额外解析远端 `.gitignore`。索引跳过敏感文件、符号链接、含空字符的文件、空文件及超过 100 KiB 的文件。

每根使用 `ai.index.maxFiles`（默认 10,000）及 `ai.index.maxMemoryMB`（默认 256 MiB）。候选文件按提供方枚举顺序选取，跳过的大文件也可能占用候选名额。枚举最多访问 200,000 个条目，最多向下展开 64 层目录。达到限制时检查「仅索引部分文件」提示。内存预算估算保留的索引数据，刷新期间新旧快照可能同时存在。

### 离线回归

按上文准备好 Electron 和编译输出后，在仓库根目录执行以下命令。无显示服务的 Linux 可用 `xvfb-run -a npm run test:ai:index:uri` 启动第二项。

```sh
npm run test:ai:index:unit
npm run test:ai:index:uri
```

[单测](../../unit/ai/aiIndexService.test.ts) 覆盖原生连接的主机校验、能力变更、取消迟到读、模型输入计数、排除与预算。[桌面脚本](uri.mjs) 在真实 Electron 工作台注册离线文件提供方，先检查多根同名文件、断开恢复和键盘跳转，再移除其他根，仅保留一个无监听的只读根，实际点击刷新、搜索和编辑器跳转。

检查 `.build/ui-redesign/studio-index-uri-report.json` 中的 `pass` 和逐项 `checks`，对照同目录的 `studio-index-uri-multiple.png` 和 `studio-index-uri-virtual.png`。报告始终标记 `externalHostsVerified: false`。历史本地索引 CI 记录和离线脚本都不能证明真实网络、远程扩展宿主或外部提供方已通过。

### 外部验收

1. 准备两个已获授权、可以独立断开和恢复的远程工作区 A、B，以及一个支持枚举和读取、没有可靠文件监听的只读虚拟提供方。使用独立测试目录和合成文件。原生 `vscode-remote` 每个窗口只绑定一条连接，分别在两个窗口打开 A、B。若根的 authority 与当前窗口不符，应提示在对应主机窗口打开，不能读入当前主机的同路径文件。支持自行路由多个 authority 的提供方可另在同一窗口并列挂载两个根。
2. 在 A、B 的相同路径 `src/same.ts` 分别将 `D2_ALPHA`、`D2_BETA` 放在第 2、3 行。初次索引后分别检索两个词，每个来源应仅命中自己的标记。打开结果，核对编辑器资源的 scheme、authority、路径和选中行。若同窗多根，再核对来源序号和目录名。
3. 保持窗口打开，断开 A 并刷新 A，检查上次快照时间、命中仍可查、无法跳转时有提示。更新 B 并确认能查到新内容。恢复 A，改名再删除测试文件，每步刷新并核对旧命中消失。交换 A、B 重复。连接恢复需要重载窗口时，另记为重新建立索引，不能算作原窗口快照恢复。
4. 仅打开外部只读虚拟根，通过提供方的上游测试数据源添加、修改、删除文件。在没有事件时，手动刷新前仍见旧快照，刷新后结果与上游一致。检查命中打开正确 URI，索引不写入来源。再以两个可读文件将 `ai.index.maxFiles` 暂设为 1，确认部分索引提示，恢复配置并刷新。扫描期间试一次取消和继续。
5. 逐项记录版本、系统、提供方类型、复验时间、快照时间、命中行、断开与恢复结果、限制提示及未测项。截图遮蔽真实主机、账号和私人目录。外部验证缺少任一提供方时，将对应项标为待验。

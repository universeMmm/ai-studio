# 技能、MCP 与扩展工具回归

先运行 `npm run compile`，然后运行 `npm run test:ai:capabilities`。需要允许本机 Electron 启动和 loopback 监听。

测试创建独立用户数据目录、项目、合成技能文件和本机 MCP HTTP 服务，不使用真实模型、API 密钥或用户的服务器配置。

验证原生 MCP 发现和初始化、主 Agent 工具调用、完整 JSON Schema 的透传、用户工具选择、错误结果、审批拒绝、停用与取消，以及技能发现和本轮上下文注入。

两个 MCP 服务也会各自公布同名的 `fixture_read`。A 在等待批准时刷新目录，夹具返回 HTTP 503。原批准失效，B 仍需单独批准。报告中的 `failedRefreshes`、`callTargets` 和两次审批内容用于核对来源与实际调用。

网络测试先比较生产会话与独立系统代理会话的解析结果，再仅在测试 Electron 进程内把同一 Chromium 代理解析器指向本地代理。使用无法直接解析的 `.invalid` 地址，验证 MCP 确实经过代理。不会更改操作系统代理；不覆盖第三方 stdio 服务内部的联网行为。

报告写入 `.build/ui-redesign/studio-mcp-runtime-report.json`。测试关闭其 Electron 和本机服务，保留临时测试目录便于诊断。

## A5 · MCP 连接运行位置与授权范围

[宿主选择](../../../src/vs/workbench/api/browser/mainThreadMcp.ts)先匹配连接集合的远程标识和扩展宿主。stdio 需要能启动进程的宿主。HTTP 客户端所在位置和服务执行工具的位置可能不同。[连接解析](../../../src/vs/workbench/contrib/mcp/common/mcpRegistry.ts)会处理变量替换、信任及启动选项。下表描述当前实现和需要核对的边界，不代表实际服务已通过隔离验收。

| 类型 | 执行位置 | 凭据和文件范围 | 网络与取消 | 本轮证据 |
| --- | --- | --- | --- | --- |
| 本机 stdio | 本机扩展宿主启动子进程 | 由启动配置及宿主提供环境、工作目录与可见文件。工作目录本身不会限制文件访问 | 出站访问取决于运行时策略。单次取消、停止连接和子进程退出要分开观察 | macOS arm64 原生运行时和桌面端均已验证合成服务读取、拒写、取消、复用与退出。其他系统另验 |
| HTTP 服务 | 匹配宿主发起请求，服务方执行工具 | 连接配置决定请求授权。不会因为打开本地项目就自动挂载目录，实际发送的工具参数可能含项目内容 | 客户端代理和服务端出站策略各自生效。客户端取消后应丢弃迟到结果，仍需服务端证据确认任务停止 | 双回环服务可验证代理、审批和断线。真实第三方后端未验证 |
| 远程工作区中的连接 | 以连接集合归属匹配宿主。远端 stdio 在对应远程宿主执行，HTTP 工具仍在服务端执行 | 解析变量、环境、凭据来源及目录权限均须在实际宿主确认。本机配置不能代替远端证明 | 记录远端网络策略、断线后任务状态、重连身份与取消结果 | 无外部双主机实测。索引可读不表示允许执行命令 |
| Docker 或 Podman 候选 | 由实际容器运行时决定，远程引擎需要单独确认 | 用合成数据核对显式只读挂载、临时目录和最小环境 | 核对容器出站策略、停止后子进程及临时资源回收 | 本次 macOS 主机的 PATH 中均未找到，未实测容器 |

[原生 MCP 启动包装](../../../src/vs/workbench/contrib/mcp/common/mcpSandboxService.ts)只适用于支持的 stdio 环境。它与 AI Studio 内置命令的隔离测试分开验收。连接状态、缓存的工具目录、单次调用批准、服务端执行结果和进程隔离均需分别记录。故障复验使用两个独立的合成服务，仅记录阶段、相对耗时、退出状态和合成任务编号，不写入授权头、环境值或实际用户目录。

### 连接、授权与故障复验

从「技能与连接 → MCP 连接」查看执行位置、工具目录和上次异常。新连接默认可选。将连接设为必需会影响本机所有项目的新任务。找不到服务或启动未完成时，本轮任务不会发给模型，可以重新连接或把它改回可选。失联条目也能直接移除。历史重试保留原来的工具范围，不会启动新服务。

- `ai.mcp.requiredServers` 由面板维护，按连接集合、服务定义和宿主标识区分同名连接。必需列表格式无效时暂停发送。工作区设置不能更改本机要求。
- `ai.mcp.startupTimeoutMs` 默认 10000，允许 500–120000。发现连接和并发启动各有等待时限。自动启动遵循 `chat.mcp.autostart`，选择 `never` 后需手动连接。缓存工具仅供查看，连接更换后旧目录和旧审批失效。
- `ai.mcp.callTimeoutMs` 默认 60000，允许 500–600000。从本次批准后开始计时。超时会请求取消，不会自动重试。服务方可能仍在执行，重新操作前请核对结果。
- Studio 只接纳已解析的 HTTP(S) 连接和 macOS 本机、启用沙箱且确实经过原生运行时包装的 stdio 连接。后者的默认放行项包含工作目录、`~/.npm` 写入和 `registry.npmjs.org`，还需核对自定义文件及网络规则。每个连接单独生成临时配置。远端 stdio、其他系统 stdio、容器暂不纳入此范围。启用、连接及设为必需都不会批准工具调用。

完成桌面编译和 Electron 准备后，在仓库根目录依次运行以下命令。

| 命令 | 检查 | 结果 |
| --- | --- | --- |
| `npm run test:ai:mcp:lifecycle` | 真实工作台和两个本地 HTTP 服务。可选启动失败、必需项拦截、重连、调用超时、独立审批、取消、迟到回复、停用、失联与移除 | `.build/ai-mcp-lifecycle/report.json` 和同目录截图 |
| `npm run test:ai:mcp:stdio` | macOS 桌面端启动本机合成服务，核对拒绝、批准读取、受限路径拒写、取消后复用、停用后进程和设置清理。其他系统记录跳过 | `.build/ai-mcp-stdio/report.json` |

两项桌面测试均替换模型，使用独立临时配置。远程集合只模拟归属，不能证明远端主机能力。HTTP 测试只访问本机回环地址。原生运行时对照的 `desktopVerified` 固定为 `false`，桌面证据单独见上表。

### A5 · 本机 stdio 运行时对照

在仓库根目录运行 `node test/integration/ai-capabilities/isolation.mjs`。脚本只需要项目 Node 环境及已安装的依赖，不启动 Electron。报告写入 `.build/ai-capabilities/isolation-report.json`。默认仅检查 Docker 和 Podman 命令是否在 PATH 中，`onPath` 不代表引擎可用。

[验收脚本](isolation.mjs)在 macOS 和 Linux 通过 Node 调用项目安装的 `@vscode/sandbox-runtime/dist/cli.js --settings … -- …`，沿用 MCP 的参数引用方式、内置 rg、可写工作目录和显式禁止写入的子目录。macOS 需要 sandbox-exec，Linux 需要 bwrap 和 socat。为隔离夹具，HOME 和临时目录均指向本轮临时目录，允许访问的域名列表为空。产品的本机启动使用 Electron 的 Node 模式，且会加入默认域名。测试不发起外部请求，也不证明产品的网络隔离。

每个后端运行同一个[合成服务](isolationServer.mjs)。宿主先写入随机文本，服务完成 MCP 初始化和工具发现后读回该文本。随后尝试追加内容，要求收到明确的拒写错误，进程退出后再由宿主比对原文。另有两个等待中的调用。第一个发出进度通知后，客户端发送 `notifications/cancelled`，查询服务端确认任务已移除，并再次读取。第二个发出进度通知后，客户端关闭标准输入，要求进程在五秒内正常退出，且没有迟到回复。报告中的 `timingsMs` 分别记录初始化、发现、读写、取消、复用和关闭耗时。初始化限时十五秒，其余每阶段五秒。

如需实测容器，请先准备好带有 Node 的可信本地镜像，将下列命令中的 `LOCAL_IMAGE_ID` 替换为已有镜像 ID。每次运行只比较一种引擎与原生路径，后一次会覆盖报告。

```sh
node test/integration/ai-capabilities/isolation.mjs --engine docker --image LOCAL_IMAGE_ID
node test/integration/ai-capabilities/isolation.mjs --engine podman --image LOCAL_IMAGE_ID
```

Docker 默认使用 `/var/run/docker.sock`，Linux Podman 默认使用本机存储。也可通过 `--socket` 指向已启动的本机引擎 Unix 套接字，macOS Podman 需要这个参数。仅使用连接本机引擎的套接字。脚本不启动虚拟机，不拉取镜像，容器使用 `--pull=never --network=none --read-only`，只读挂载合成目录并移除所有附加能力。写入必须返回 `EROFS`。结束后按本次唯一标签核对容器是否消失，自动清理失败仍记为失败。

`native.status` 或指定引擎的 `status` 不是 `passed` 时，脚本以非零状态退出。Windows 的 MCP stdio 包装未启用，平台或必要依赖缺失记录为 `unsupported`。此时若 Node 支持 `--permission`，会单列一轮受限文件访问对照，结果只记入 `comparison`。启动后出现故障则保留失败阶段和退出状态，不重试未隔离运行。上述结果只覆盖合成服务的文件授权、协议与生命周期。桌面连接、用户批准、真实服务、远程宿主和容器产品接入仍须各自验收。

## 扩展工具

侧栏「技能与连接 → 扩展工具」列出工具名、扩展 ID 和工具 ID。首次使用前，请在受信任项目中为所选工具设置「每次询问」。这项设置按工具 ID 保存在本机，适用于所有项目。打开权限后，模型可以看到工具说明和参数格式。只有本次确认通过，扩展才能收到这次调用的参数。扩展还可以要求额外确认，此时跳过会阻止执行，但扩展已经收到准备参数。

运行 `npm run test:ai:extensions`。开发版会加载一个临时扩展，使用回环模型完成五轮对话。检查侧栏更改只影响所选工具、跳过与暂停均未激活扩展、只读继续不再提供该工具、附加确认可以拒绝或允许、成功调用不包含会话令牌和工作区信息。测试结束后删除临时配置，调用计数见 `.build/ai-capabilities/extension-report.json`。这组测试不验证第三方扩展自身的行为或进程隔离。

## 动态工具注册

使用支持 `node:sqlite` 的工程 Node 环境、Git 和开发版 Electron，运行 `npm run test:ai:tool-providers`。脚本将[三个示例](providers/README.md)装入隔离的扩展目录，使用临时用户配置和本机模拟模型。HTTP 请求仅发往临时回环服务。SQLite 以只读方式打开，脚本结束时比对数据库文件。CLI 固定执行 `git --version`。

扩展需在 `enabledApiProposals` 中声明 `aiToolProvider`，并在开发版获准使用该提议。向 `vscode.ai.registerToolProvider` 传入[定义与处理函数](../../../src/vscode-dts/vscode.proposed.aiToolProvider.d.ts)，将返回的注册对象加入 `context.subscriptions`。同一扩展不能同时注册两个同名工具。主程序用 `ai.<发布者>.<扩展名>.<工具名>` 作为注册 ID。权限键在该 ID 前加 `extension:`。扩展替换工具后，原审批不会转给新实例。

输入模式的根类型为 `object`，每个节点都需声明单一类型。支持嵌套对象、数组、必填字段、额外字段约束、标量枚举、长度和数值范围。未支持的模式会在注册时被拒绝。参数校验先于审批。执行超时默认 30 秒，可设置为 100 至 120000 毫秒，等待用户确认的时间不计入。扩展应监听取消令牌，及时清理自己的网络请求和子进程。

在 `.build/ai-tool-providers/report.json` 核对同名工具各自的模型别名、审批与执行顺序。检查同目录的 `permissions.png`、`http.png`、`input-source.png`、`invalid.png` 和 `timeout.png`。测试刻意延迟部分调用，确认停止、注销、重注册和超时之后，迟到的结果不会进入后续请求。脚本还会比对扩展 ID 和临时副本的真实路径，卸载正在运行的 HTTP 示例并停用 CLI 示例，随后单独调用 SQL。可在报告的 `lifecycle` 核对安装与启用状态。测试覆盖主程序调度和示例扩展，不证明任意扩展会遵守能力声明或主动终止外部操作。

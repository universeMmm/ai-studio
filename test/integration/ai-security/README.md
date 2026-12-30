# AI 安全基线回归

使用临时工作区、临时配置和合成密钥，不连接真实模型服务，不读取用户的密钥。桌面测试会打开并自动关闭一个独立 AI Studio 窗口，请勿手动关闭。

```bash
npm run check:ai
node test/integration/ai-security/ci-report.mjs probe
npm run test:ai:security
npm run compile
npm run electron
npm run test:ai:security:desktop
node test/integration/ai-security/ci-report.mjs verify
```

`test:ai:security` 调用产品中的沙箱策略、主进程上下文创建和命令执行器，只有 IPC 传输替换为同进程桥接。它验证工作区写入、自动命令只读、越界写入拒绝、工作区外的私有目录读取拒绝、环境凭据剔除、网络拒绝、进程失败、取消和临时目录回收，包含空格、单引号和 `$()` 路径。网络探针只访问本机临时 HTTP 服务。子进程首次写入心跳后才发出取消请求。从请求发出到返回应少于 3 秒，随后再观察 500 毫秒，确认心跳停止。

`test:ai:security:desktop` 通过真实工作台服务与 Electron IPC 执行命令，验证默认沙箱、外部命令审批、同一命令逐条审批、关闭沙箱后强制审批、隐藏旧设置、旧模型密钥不再自动填入，以及密钥保存失败时保留模型配置。外部命令与关闭沙箱后的命令都要返回 `[REQUIRES_APPROVAL]` 和对应原命令。策略拒绝或工作区不可用不能证明触发了审批。测试使用独立的内存 SecretStorage，确认迁移不会删除唯一的持久化旧副本。持久化成功、读取校验、冲突和失败路径由 `credentialService.test.ts` 覆盖。

只做本机原生检查时，以下命令会把结果存到独立目录，保留上次完整桌面验收。每一轮使用一个新的 UUID。在 macOS 或 Linux 的同一个终端里运行。

```sh
export AI_SECURITY_SERIES="$(node -p 'require("node:crypto").randomUUID()')"
node test/integration/ai-security/ci-report.mjs probe
npm run test:ai:security
```

本机报告位于 `.build/ai-security/local/<UUID>/`。同一终端继续运行桌面专项和 `verify` 可以补齐这一轮。完成后运行 `unset AI_SECURITY_SERIES` 恢复默认目录。托管 CI 保留原来的归档路径。单独通过原生检查时，只能说明这一部分通过。

## 托管专项和报告

在 **AI Studio CI** 的手动运行界面选择 `sandbox`。默认 `off` 保留日常回归。`both` 在 Ubuntu 22.04 和 Windows Server 2022 上分别验收，也可单选 `ubuntu-22.04`、`windows-2022` 或 `windows-2025`。新版 Windows runner 用于补充复验，结果只归属实际平台。WSL 仅计 Linux。Windows 11 用户桌面仍需用安装包另验。

获准后也可以向专用的 `codex/native-acceptance-*` 分支推送待验版本。同一次 push 另加 Windows Server 2025，与 Server 2022、Ubuntu 22.04 分别采集证据。Server 2022 的阻塞不能被 Server 2025 的成功覆盖。普通分支和拉取请求不会因此启用专项。

- Linux 托管环境准备 `bubblewrap`、`socat`、`xvfb` 和 `xauth`。手动复现同一图形环境时使用 `xvfb-run -a -s "-screen 0 1280x960x24" npm run test:ai:security:desktop`。
- Windows 探测随包 `wxc-exec.exe` 和 SDK 的 `getPlatformSupport()`。当前锁定的 MXC 0.2.0 要求 Windows build 至少 26100，另有补丁要求。Server 2022 在此版本下预期受阻。工作台过滤工具路径中的盘符根目录、用户配置和公共临时目录。命令启动前用独立临时目录运行固定的 PowerShell 回显，只授权该目录，不带入实际项目或命令。若缺少 BaseContainer 的系统库则选用随附 MXC 的 AppContainer 模式，始终要求隔离、默认断网，启动失败时不重试用户命令。Windows 夹具在用户目录下另建随机目录，退出时移除。
- `.build/ai-security/` 内的 `capabilities.json` 记录能力探测，`report.json` 和 `desktop-report.json` 分别记录原生和桌面结果。只有探测后生成、宿主一致、检查项完整且均通过的报告才能让 `acceptance.json` 标为 `passed`。托管运行还校验提交、运行 ID 和重试次数。缺少平台能力时记录 `blocked` 及原因，证据不足或用例失败时记录 `failed`，两者均令专项失败。报告以 `ai-security-report-<runner>` 归档 7 天。
- 探测、原生、桌面各自生成唯一的 `evidenceId`。两组测试启动时固定 `capabilityId`，桌面测试还会固定当时最新的 `nativeId`。三份文件必须属于同一轮且按先后顺序产生。重新探测后需要重跑两组测试，单独重跑原生后需要重新采集桌面证据，才可联合通过。同一机器、同一毫秒的其他运行也不能替代。已有的无编号历史报告只作当时记录。
- `acceptance.json` 的 `generatedAt` 是本次核验时间。`evidenceGeneratedAt` 中的 `capabilities`、`native` 和 `desktop` 分别记录原始探测、原生测试和桌面测试开始时的 UTC 时间。时间采用生成脚本写出的带毫秒 ISO 格式，无效日期及缺失值显示为 `null`。托管运行摘要也列出这些时间。本地可用 `verify` 复核与当前版本匹配且关联完整的报告，复核不会重新运行测试。探测时间晚于核验时间时判为 `blocked`，专项报告时间超出探测至核验的区间时判为 `failed`。
- 桌面脚本逐项记录已通过的检查。专项中断时，`reasons` 在宿主与时间均匹配的前提下列出尚未证实的检查项，可能包括未运行的后续步骤。请在原报告中查看失败原因。缺少有效 Electron 版本号、取消耗时超限或清理失败均无法通过验收。
- `commandSandbox.test.ts` 注入缺少 bubblewrap 的上下文，验证命令没有启动、修改与清单保留、独立任务可继续、依赖任务仍等待。执行器记录“测试未运行”和原因，夹具模拟依赖缺失和模型的任务选择。`node --test test/integration/ai-security/ci-report.test.mjs` 只验证报告判定规则。这些用例均不计入原生平台通过数。
- 对实际拒绝启动的 Windows 主机，桌面夹具还在临时项目写入一份变更并请求测试，检查测试及依赖任务继续等待、修改清单可完成、磁盘内容保留。结果单列在 `desktop-report.json` 的 `unavailableTask` 中。即使这些检查全部成功，也不能把原生或桌面沙箱记为通过。

## 平台条件与边界

- macOS 使用系统 Seatbelt；Linux 需要可用的 `bubblewrap` 和 `socat`；Windows 使用随应用提供的 MXC。缺少依赖、配置不合法或启动失败时阻止执行，不自动降级为无沙箱命令。
- Linux 桌面测试需要图形会话或 Xvfb。Windows 的原生 MXC 权限与网络行为仍需在真实 runner 验证；配置单测不能代替原生验收。
- `ai.commandSandbox` 默认 `required`，网络默认阻断。用户显式改为 `off` 后每条命令均需批准；工作区设置不能放宽此策略。
- 默认按需审批只自动放行 `pwd` 和字面量 `echo`，给予只读工作区权限。Git、包管理器、解释器等外部程序需要批准；批准后的沙箱允许工作区及本次临时目录写入。子进程使用最小环境变量列表。
- 沙箱覆盖 `run_command`，不自动覆盖第三方 MCP 进程、模型 HTTP 请求和其他文件服务。获准执行的命令可以读取授权工作区内的内容；不要把整个人员主目录作为工作区授权。
- 文件工具固定本轮工作区根路径，在读取前后和写入前重新校验真实路径。它们仍不是基于原生句柄的原子文件操作，极短的替换/恢复竞态尚未完全消除。工作区外路径继续拒绝，不提供自动扩权。

# B1 首个 Windows 内部包

第 04 期准备 x64 普通用户安装器的参数和离线校验。第 05 期在 Windows runner 生成安装器，再在 Windows 11 x64 标准用户桌面验收。本文不提供发布或签名入口。内部包始终标记为 `internal-only`，签名状态需要实测。

## 先在任意开发机检查参数

从仓库根目录执行以下命令。两者仅需 Node.js，不安装依赖、不构建、不启动应用。

```sh
node scripts/ai-win32-internal.mjs
node --test test/integration/ai-package/win32-internal.test.mjs
```

[参数脚本](../../../scripts/ai-win32-internal.mjs)读取源码中的版本、产品标识、Electron 头文件目标、锁定的 Inno Setup 和 Windows 内置扩展。省略提交时输出 `commit: null` 的预览。传入完整 40 位小写提交值后，计划中会列出 [构建读取的环境变量](../../../build/lib/getVersion.ts) `BUILD_SOURCEVERSION`。脚本不会自行设置环境变量，也不能证明工作区与该提交一致。

| 项目 | 内部包参数 |
| --- | --- |
| 构建机 | Windows x64，使用仓库 `.nvmrc` 指定的 x64 Node.js，npm 低于 11.2.0 |
| 依赖 | 按[安装前置检查](../../../build/npm/preinstall.ts)准备 Visual Studio C++ 工具链、Python 和 Windows SDK。将 x64 `signtool.exe` 加入 PATH，产品打包预处理也会使用它 |
| 目标 | `win32`、`x64`、`user`、`dev`。不添加 `--sign` 或 `--debug-inno` |
| 程序 | `../VSCode-win32-x64/AI Studio.exe`，应用入口 `resources/app/out/main.js` |
| 文件助手 | `resources/app/ai-file/ai-file-win32-x64.exe`，MSVC x64 编译，独立校验架构和文件摘要 |
| 安装器 | `.build/win32-x64/user-setup/VSCodeSetup.exe`，由[用户级安装任务](../../../build/gulpfile.vscode.win32.ts)和 [Inno 配置](../../../build/win32/code.iss)确定 |

## 手动准备 Windows 内部包

[独立工作流](../../../.github/workflows/ai-win32-internal.yml)只接受 `workflow_dispatch`，使用 Windows Server 2022 x64 托管 runner。仓库内容权限为只读。工作流不使用签名凭据，不创建 Release。脚本和工作流通过本地静态检查后，仍需一次真实运行验证构建与传输。

1. 确认产物可见范围。**所有有仓库读取权限的登录用户都能下载运行产物**。在公开仓库中，内部测试标签不会限制访问。需私密传递时请使用访问受限的仓库。参见 [GitHub 产物访问说明](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/download-workflow-artifacts)。
2. 工作流进入仓库默认分支后，具有写权限的维护者在 GitHub Actions 中选择 **AI Studio Windows x64 internal (unsigned)**，点击 **Run workflow**，选择已审查且包含脚本的分支。参见 [GitHub 手动运行说明](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow)。
3. 工作流核对干净检出与事件提交，固定 `BUILD_SOURCEVERSION`，检查 Node.js、npm、SDK 和空输出目录。按顺序完成依赖安装、离线校验、`vscode-win32-x64-min`、`vscode-win32-x64-inno-updater`、`vscode-win32-x64-user-setup`。完整的 [桌面打包任务](../../../build/gulpfile.vscode.ts)会清理同级输出目录，`-min-ci` 仅适用于已有编译结果的场景。
4. [文件校验](check-win32-internal.mjs)核对程序与安装配置中的提交、版本、应用标识、目标和入口，检查声明的内置扩展、更新器和解包的原生模块，计算安装器 SHA-256。同时检查 CMD 和 shell 启动脚本能指向本包程序与 `out/cli.js`，更新器与 `vcruntime140.dll` 架构相符，SQLite 和 Parcel 的原生模块位于加载器要求的位置。程序及原生模块按 [Microsoft PE 格式](https://learn.microsoft.com/en-us/windows/win32/debug/pe-format)检查 x64 机器字段。[Inno 引导程序](https://jrsoftware.org/ishelp/topic_setup_setuparchitecture.htm)允许 x86 或 x64。检查文件头不能证明安装器包含预期程序，也不能验证签名或模块加载。 在调用 Inno Setup 前，流程会先执行 [Windows 文件专项](../../unit/ai/nativeFileWindows.test.ts)，拒绝空测及跳过。安装器生成前后均核对应用目录内的助手和编译产物，要求架构为 x64、文件摘要一致、助手目录只含正式程序。安装后还需在目标机对照 `internal-evidence.json` 的 `nativeFileHelper` 复核实际文件。
5. Windows 另用 [Get-AuthenticodeSignature](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.security/get-authenticodesignature) 核验程序和安装器。此流程要求安装器为 `NotSigned`，程序为 `Valid` 或 `NotSigned`。PowerShell 独立计算 SHA-256，与 Node.js 结果不同即停止。检查 `internal-evidence.json` 的顶层 `authenticode` 获取实测状态。嵌套的 `inspection.signature` 仅描述离线检查，始终为 `unchecked`。
6. 仅当构建和核验全部成功后，产物 `ai-studio-win32-x64-user-internal-unsigned-<提交>-<尝试次数>` 收录 `VSCodeSetup.exe`、`VSCodeSetup.exe.sha256` 和 `internal-evidence.json`，保留 7 天。Mac 从同一次运行的 **Artifacts** 下载并解压，核对证据中的提交、运行 ID 和尝试次数，在解压目录运行 `shasum -a 256 -c VSCodeSetup.exe.sha256`。这里核对安装器本身的摘要，归档文件的摘要另计。

## 本地复核工作流

安装仓库锁定的依赖后，可在任意受支持的开发机运行以下命令。[工作流测试](win32-workflow.test.mjs)使用锁文件中的 `js-yaml`，并按 Gulp 所在目录解析 `innosetup`，核对实际编译器的路径和包版本。当前布局为 `node_modules/innosetup/bin/ISCC.exe`。测试不会启动编译器或 GitHub Actions。

```sh
node --test test/integration/ai-package/win32-internal.test.mjs test/integration/ai-package/win32-workflow.test.mjs
```

工作流固定使用 [checkout v7.0.1](https://github.com/actions/checkout/commit/3d3c42e5aac5ba805825da76410c181273ba90b1)、[setup-node v7.2.0](https://github.com/actions/setup-node/commit/8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce) 和 [upload-artifact v7.0.2](https://github.com/actions/upload-artifact/commit/cf430e030ddbb5b0abf93d22962f4752f3646cd9) 的完整提交。升级时复核宿主兼容性、缓存、凭据和上传范围。

## 待真实平台验收

- Windows 11 x64 标准用户首次安装、全新配置、首次启动、拒绝或取消工具审批、文件审查和一次真实编辑。[文件助手](../../../native/ai-file/README.md)已接入 Windows x64 本地 NTFS。交叉编译只能检查构建与 PE 结构，安装后的读写和恢复必须在实际 Windows 工作台验收。
- 将 `STUDIO_TEST_APP` 指向实际安装的程序，再运行 `npm run test:ai:package`。该[冒烟脚本](run.mjs)带有预配置的本地模型夹具，全新配置、SQLite、监听、沙箱、升级保留会话和卸载仍需独立验证。
- [Windows 依赖处理](../../../build/gulpfile.vscode.ts)中保留上游公司和版权字段。正式签名前需独立核对元数据、发布者及时间戳，内部文件检查记录不可充当发布验收。

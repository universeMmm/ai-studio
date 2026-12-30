# AI Studio Linux deb 离线预检

首测目标是 **Ubuntu 22.04 x64**。Debian 架构名为 `amd64`。[构建任务](../../../build/gulpfile.vscode.linux.ts)还包含 ARM、RPM 和 Snap 组合，这些组合各自需要实际产物与安装记录。

## 在已有 deb 上执行

使用与产物对应的仓库版本和项目 Node 环境。预检需要仓库依赖、Linux 的 `/proc/self/fd` 和 `/usr/bin/dpkg-deb`。在普通用户环境运行即可。预检不需要网络或管理员权限。

1. 确认产物来自 `vscode-linux-x64-prepare-deb`、`vscode-linux-x64-build-deb` 对应流程。[准备步骤](../../../build/linux/studioDeb.ts)读取发行方提供的 `AI_STUDIO_DEB_MAINTAINER`。需要真实的维护者显示名与邮箱，测试中的 `example.invalid` 仅供离线模拟。预检直接检查包内记录的格式，无需设置这个变量。
2. 产物应位于仓库的 `.build/linux/deb/amd64/deb/`。将 `DEB_NAME` 设为其中一个文件的**文件名**，格式为 `ai-studio_<package.json 版本>-<数字修订号>_amd64.deb`。脚本不会自动挑选最新文件。
3. 如果有独立可信渠道的摘要与提交号，将 `EXPECTED_SHA256` 和 `EXPECTED_COMMIT` 分别设为 64 位和 40 位小写十六进制值。从仓库根目录执行下列命令。

```sh
node test/integration/ai-package/check-linux-deb.mjs "$DEB_NAME" \
  --sha256 "$EXPECTED_SHA256" --commit "$EXPECTED_COMMIT"
```

没有可信对照值时可单独省略相应选项。输出中的 `comparedDigest` 和 `comparedCommit` 表明执行了哪些比对。脚本计算的 SHA-256 可标识样本，单独使用无法证明发行渠道或签名可信。

| 退出码 | JSON 状态 | 含义 |
| --- | --- | --- |
| 0 | `inspected` | 输入包的静态检查完成。安装、原生 ABI、实际依赖装载及签名仍待验证。 |
| 1 | `failed` | 参数、归档、身份、权限、入口、依赖或指定的对照值存在问题。按 `reason` 排查。 |
| 2 | `blocked` | 缺少输入、Linux 环境、工具或可访问的文件，或工具被中断。 |

所有状态均保留 `releaseEligible: false`。报告写到标准输出。检查时应同时记录本次退出码，避免沿用旧报告。

## 静态检查范围

- 对固定目录逐层打开文件描述符，拒绝软链接目录、非常规文件、多重硬链接和超过 512 MiB 的包。计算全包 SHA-256，并在检查前后复核文件身份、大小和时间戳。
- 仅让系统 `dpkg-deb` 通过继承的文件描述符输出控制区与文件区的 tar 流。逐段在内存检查，禁止执行包内代码、安装钩子或将内容解压到文件系统。每个子进程限时 120 秒。控制区最多 2 MiB，文件区最多 2 GiB，每区最多 10 万个条目。仅支持本任务使用的常规文件、目录、GNU 长文件名及一个固定的相对 CLI 链接。遇到其他格式应先审查生成方式。
- 控制区仅允许 `control`。逐项核对[专用模板](../../../resources/linux/debian/studio-control.template)和 [amd64 依赖清单](../../../build/linux/debian/dep-lists.ts)，按准备步骤复算安装体积。`bubblewrap`、`socat` 属于推荐依赖，清单中出现它们不能证明目标机已安装。
- 核对桌面启动、URL 处理、工作区 MIME、AppStream、命令行入口和补全模板。检查图标 PNG 文件头，核对应用身份、版本、提交及主程序和 CLI 所需文件。抽取 Electron 程序、辅助程序、AI 文件助手及两种模块目录下 `.node` 的 ELF 文件头，核对 x86-64 并检查 SQLite 与文件监听模块。文件头无法证明动态链接、Electron ABI 或功能正常。
- 报告只列核验状态和固定格式的元数据，不回显维护者邮箱、输入路径、归档正文或工具原始错误。报告中的发行版、架构及 Electron 版本是构建目标。

## 已测与待验

从仓库根目录运行独立测试。测试使用合成的内存 tar 记录、ELF 文件头和已知散列样例，无需制作或安装 deb。

```sh
node --test test/integration/ai-package/linux-deb.test.mjs
```

在 macOS arm64 开发机上已验证上述测试、缺少参数和非 Linux 环境的阻塞返回。没有用真实 deb 运行 `dpkg-deb`。以下结果需要单独归档。

1. 在干净 Ubuntu 22.04 x64 上对真实 deb 执行预检。登记包摘要、提交、发行渠道与签名验证记录。保存系统版本、架构、桌面会话和图形后端。
2. 用系统包管理器完成安装，在开发目录之外以普通用户启动。记录安装后的 Electron 版本、原生模块 ABI、动态库装载、SQLite、文件监听及 AI 文件助手的实际结果。检查推荐依赖缺失与就绪时的[沙箱行为](../ai-security/README.md)。
3. 从桌面及 CLI 启动，复验本机模型、取消、文件更改、撤销和索引。记录升级前后的配置与入口，再验证卸载及残留。每份证据关联同一份包摘要，升级另记目标版本的摘要。

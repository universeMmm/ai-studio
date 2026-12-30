# AI Studio 本地文件助手

用于单个本地普通文件的读取、独占创建、带预期版本的更新和移除。[主进程](../../src/vs/code/electron-main/app.ts)和[工作区入口](../../src/vs/platform/ai/node/workspaceFile.ts)核验窗口与本地根目录的绑定。调用方还须按操作核验用户授权。原生进程以当前用户身份运行，本身没有授予权限或隔离工作区的能力。

## 构建和分发

在仓库根目录执行 `npm run build:ai:file`。macOS 使用 Clang 和系统 CommonCrypto，Linux 使用支持 C++17 的 `c++`、OpenSSL 头文件和 `libcrypto`。Windows x64 需安装 Visual Studio C++ x64 构建工具和 Windows SDK，脚本用 `vswhere` 找到开发者环境并使用 MSVC 编译。脚本在其他系统上打印能力不支持并正常退出，运行时返回 `unsupported`。

开发版使用 `.build/ai-file/ai-file-${process.platform}-${process.arch}`，Windows x64 文件名为 `ai-file-win32-x64.exe`。打包版使用应用的 `appRoot/ai-file/` 下同名的可执行文件。[打包任务](../../build/gulpfile.vscode.ts)在目标平台和架构与构建机相同时编译，交叉打包需要提前准备目标产物。分发前还须在对应平台核验签名、执行权限和动态库加载。

## Windows x64 本地 NTFS

[Windows 助手](windows.cpp)与 [Node 包装](../../src/vs/platform/ai/node/nativeFile.ts)使用同一个 v1 二进制管道。工作区、受控的外部单文件、编辑器恢复和 Notebook 保存共用此入口。调用助手时隐藏控制台。主进程独立验证窗口、工作区根和单文件批准。Windows 尚未开放分页案例的 `createCheckout` 及隔离仓库写入。

- [路径核验](../../src/vs/platform/ai/common/windowsFilePath.ts)只接受本地固定盘的盘符绝对路径。盘符不区分大小写，其他分段须与规范路径一致。拒绝 UNC、映射盘、设备名、替代数据流、短名称别名、重解析点和多重硬链接。权限不足、文件被其他进程占用或不支持该卷时，操作可能失败，不回退到普通路径写入。
- 只按盘符打开卷根目录。之后用 [NtCreateFile](https://learn.microsoft.com/en-us/windows/win32/api/winternl/nf-winternl-ntcreatefile) 相对于上一层目录句柄打开一个分段，同时检查目录和文件身份。身份包含授权根的边界、目录链、名称、[卷与文件标识](https://learn.microsoft.com/en-us/windows/win32/api/winbase/ns-winbase-file_id_info)以及创建时间。版本还核对大小、属性、修改时间、状态变更时间和原始字节。单文件探测只取得元数据，实际读取前再次核验。
- 创建时核对之前确认的最长父目录链，逐级独占创建缺少的目录，先在同一父目录写好临时文件。通过 [NtSetInformationFile](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/ntifs/nf-ntifs-ntsetinformationfile) 按[单一文件名](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/ntifs/ns-ntifs-_file_rename_information)发布，拒绝替换同名条目。考虑到[同名重建时的文件系统行为](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/fltkernel/nf-fltkernel-fltgettunneledname)，发布后先从手中同一个句柄取得身份，关闭写入句柄后再以读句柄核对身份和字节，并取得最终版本。
- 更新不截断原文件就先读取并核对版本。创建带受限访问控制列表的恢复副本并校验，持有原句柄原地写入。部分写入失败时，仅在内容仍符合本次进度时尝试还原。无法确认恢复则报告 `incomplete`，保留可用的恢复文件。移除用已核验的文件句柄设置[删除标记](https://learn.microsoft.com/en-us/windows/win32/api/winbase/ns-winbase-file_disposition_info)，关闭后核对原名称是否空缺。不会再按原路径删除后来出现的文件。
- 上述检查不保证断电恢复或跨进程事务。测试时在本地 NTFS 临时目录运行 [Windows 专项](../../test/unit/ai/nativeFileWindows.test.ts)。[部分写入及恢复失败](test-windows-write.hpp)只在额外编译的测试程序中注入，正式构建不包含该文件。2026-12-25 在 macOS 上完成交叉编译和 PE 结构检查。2026-12-29 [Windows Server 2022 x64](https://github.com/universeMmm/ai-studio/actions/runs/52579982096/job/162694078442) 使用 MSVC 构建并在 NTFS 上通过 19 项路径与文件专项，禁止跳过。短写及恢复失败由测试程序注入。尚未覆盖所有权限与共享模式、真实断电和签名包安装。

## macOS 与 Linux 的调用及限制

[Node 包装](../../src/vs/platform/ai/node/nativeFile.ts)通过管道传递根、相对路径和原始字节。只允许主进程决定可执行文件的绝对路径。独立测试才使用仓库根目录下的默认路径。`isNativeAIFileAvailable` 检查平台、文件类型、权限和可执行性，实际加载失败仍会报告错误。

- 普通工作区请求的根必须是当前工作区授权的本地规范路径。外部单文件请求由主进程独立核验，不会将父目录加入工作区。相对路径禁止空段、上级引用、反斜杠、冒号、敏感名称和恢复文件名。原生助手从磁盘根逐段用 `openat` 打开目录，禁止跟随符号链接，保留并复核目录句柄。只处理链接计数为一的普通文件。根和相对路径各最多 64 个分段，并受系统长度限制。
- `readNativeAIFile` 最多读取调用方预算和 16 MiB 中较小者。[成功结果](../../src/vs/platform/ai/common/nativeFileTypes.ts)返回原始字节、身份和版本。身份绑定授权根边界、目录链、文件名和设备及 inode，在 macOS 还包含出生时间。版本包含文件状态、纳秒级时间字段及完整字节的摘要。比较值不具备授权作用。
- 新文件预览前调用 `probeNativeAIFileParent`。探测只读，已有文件返回 `alreadyExists`。返回的 `parentIdentity` 绑定授权根、当前有效的最长父目录链和完整目标相对路径，包含尚未创建的子目录和文件名。跨根、换名或在等待确认时新增、移除、替换路径上的父目录均会使原绑定失效。
- 工作区入口创建文件时须向 `writeNativeAIFile` 提交 `{ create: true, parentIdentity }`。原生进程先根据实际持有的目录句柄核对绑定。若父目录变化，返回 `identityChanged` 并停止。只有明确发起独占创建时才用 `mkdirat` 逐级创建缺失目录并复核，已出现的目录不可复用。新文件先在同目录独占创建并写完、同步、读回验证，再通过 `linkat` 独占发布。已有名称返回 `alreadyExists`，失败可能留下本次新建的空目录。新目录和文件的请求权限分别为 0700 和 0600。
- 直接调用 Node 接口仍兼容不带绑定的 `{ create: true }`，只核验本次创建时的目录链。带绑定的调用使用独立的 `createBound` 操作，旧版原生程序会拒绝该请求。
- [内置分页案例](../../src/vs/platform/ai/node/pagingRepositories.ts)在专用临时目录里创建两份独立副本。[副本创建](../../src/vs/platform/ai/node/turnCheckouts.ts)先核验父目录，再通过内部操作 `createCheckout` 把快照中的普通权限位应用到已持有的文件描述符上，随后独占发布。原生层只接受三位八进制权限，拒绝特殊权限位。工作区写入接口不接收此参数，普通文件的创建规则保持不变。
- 更新需要上次返回的 `{ identity, version }`。目标以不截断的方式打开，拿到协作锁，核验身份、版本并准备恢复材料后再次比较。只通过持有的原文件描述符写入、调整长度、同步并读回复核。身份变化时停止，版本变化时应重新获取对应对象并复核新差异。已有文件和写入内容均须在 16 MiB 内。
- `removeNativeAIFile` 需要上次返回的 `{ identity, version }`。成功返回移除前的原始字节及该次比较使用的身份和版本，供调用方记录撤销信息。拒绝创建参数、目录、符号链接和多重硬链接。无递归或忽略版本的移除接口。
- 取消可以阻止尚未派发的写入或移除，也可以结束在途读取。变更派发后等待真实结果，避免中断恢复。失败时调用方不得退回普通路径写入或删除。

### 授权前的单文件探测

1. `probeNativeAIFile` 使用目录句柄和 `fstatat` 核对现有普通文件，不打开目标文件、不读取正文。大于 16 MiB 的文件直接拒绝。成功只返回 64 位小写十六进制的 `binding`，绑定根边界、目录链、文件名、文件身份、大小、链接数、修改与状态时间、权限和属主。
2. 主进程负责将用户决定与原请求和这份摘要绑定，限定用途、会话和有效期。摘要本身没有授权效力。获准后调用 `readBoundNativeAIFile`，先核对路径，再通过持有的文件描述符复核摘要，匹配后才读取。读取后复查文件状态与目录链。返回的正文和版本格式沿用 `readNativeAIFile`，后续编辑仍需独立核验操作权限和文件版本。
3. 这两步使用独立的 `probeFile` 和 `readBound` 协议操作。旧助手不支持时停止。普通读取回执、附带正文的探测回执和无效摘要均被拒绝。

探测只能辨别文件系统元数据可见的变化。若文件系统时间精度不足，同尺寸的快速修改可能无法区分。读取时才计算包含正文的完整版本摘要。

### 按版本移除

1. 助手持有目录链和目标文件的描述符，取得独占协作锁，复核身份和版本。在同一父目录下独占创建带 128 位随机后缀的 `.ai-studio-rollback-…` 隔离目录，检查当前用户所有、权限位为 0700、名称与所持目录句柄相符。
2. 再次核验原路径，然后把条目移入隔离目录中的 `original`。移入和恢复都要求目标名不存在。macOS 使用 [`renameatx_np` 和 `RENAME_EXCL`](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/sys/stdio.h)，Linux 使用 [`renameat2` 和 `RENAME_NOREPLACE`](https://man7.org/linux/man-pages/man2/rename.2.html)。缺少对应系统或文件系统能力时停止，禁止使用可覆盖目标的普通重命名。
3. 改名可能改变状态时间 `ctime`。助手核对移入对象的设备和 inode、文件类型、链接数、所有者、组、权限、长度和修改时间，通过原描述符逐字节比对。移入后重新绑定 `ctime`，复核目录链、原位置仍为空、句柄与隔离条目的状态仍相符，再移除隔离条目。清理仅尝试移除已核验的空隔离目录。
4. 移入后的检查或移除失败时，即使移入的是其他对象，也尝试将实际移入的对象无覆盖地移回原位置。原位置重新被占用、隔离条目被再次替换或恢复无法核实时返回 `incomplete`。仍有隔离材料时，`recovery` 指向原父目录下的 `.ai-studio-rollback-…/original`。隔离条目保留原对象的权限。恢复后应重新读取版本。

### 失败与恢复

更新前以 0600 权限独占创建同目录的 `.ai-studio-rollback-<32 位十六进制字符>`，保存并同步原字节。写入失败时，若目标身份和内容仍符合本次写入进度，助手通过原描述符还原并验证。已恢复的写入仍返回 `io`。无法确认结果或完成恢复时返回 `incomplete`，有恢复材料名称时同时返回相对于工作区的 `recovery`。此时应暂停写入，核实文件位置及内容并由用户决定如何恢复。进程异常退出或目录移动后，提示中的位置可能缺失或失效。恢复文件可能含私密内容，禁止将其正文写入日志或发送给模型。

**保证边界**　已有文件更新为原地写入。协作锁无法阻止不参与锁定的程序读写，路径复核和原地提交之间仍可发生变化。父目录绑定比较两次观察到的对象及缺失状态，无法判断期间短暂出现又消失的对象。助手在每次调用内部保留句柄，预览等待期间只保留比较值。Linux 的设备号和 inode 可能复用。

隔离期间其他程序可观察到原位置暂时空缺。0700 权限位不能阻止同用户进程或已持有文件句柄的程序改动对象，也未核验额外的访问控制列表。移入操作与预期身份比较分开执行，最后一次名称复核与 `unlinkat` 之间仍有窗口。单次独占重命名能防止覆盖占用位置的文件，无法提供跨进程原子比较并移除。断电、进程异常、目录迁移及非协作并发修改可能需要人工恢复。此接口不提供断电持久性、历史记录或整次任务撤销。

## 验证

Windows x64 在安装依赖后运行 `npm run build:ai:file`，用 `node_modules/.bin/tsgo --project test/unit/ai/tsconfig.json` 编译测试，再运行下列命令。应在 Windows x64 上拒绝跳过用例。其他系统的全量测试会将 Windows 专属用例标为待验。

```sh
node node_modules/mocha/bin/mocha.js --ui tdd --timeout 20000 --fail-zero --forbid-pending --require ./test/unit/ai/bootstrap.mjs .build/test-ai/test/unit/ai/nativeFileWindows.test.js .build/test-ai/test/unit/ai/windowsFilePath.test.js
```

macOS 和 Linux 在仓库根目录运行以下命令可单独执行[真实临时目录测试](../../test/unit/ai/nativeFile.test.ts)。

```sh
npm run build:ai:file
node_modules/.bin/tsgo --project test/unit/ai/tsconfig.json --outDir .build/test-ai-native
node node_modules/mocha/bin/mocha.js --ui tdd --timeout 20000 --require ./test/unit/ai/bootstrap.mjs .build/test-ai-native/test/unit/ai/nativeFile.test.js
```

2026-12-16 在 macOS arm64 通过 33 项，覆盖工作区请求校验、普通读写、单文件与父目录只读探测、已确认目标或父目录变化、嵌套创建、按版本移除、对象及版本变化、预算、取消和恢复。单文件探测使用临时编译的助手验证，一旦调用 `pread` 程序便退出。探测和元数据失效时的拒绝均通过该检查。两项写入与五项移除故障测试单独编译包含 [test-write-failure.hpp](test-write-failure.hpp) 或 [test-remove-failure.hpp](test-remove-failure.hpp) 的临时程序，模拟短写、I/O 错误、隔离后内容变化、移入相同字节的其他对象、链接数变化和恢复位置被占用。正式构建没有该注入路径。

2026-12-29 [Ubuntu 22.04 x64](https://github.com/universeMmm/ai-studio/actions/runs/52579982096/job/162694078251) 上的核心回归在实际临时目录执行 POSIX 助手，验证了受限读取、父目录核对、创建、原地更新与移除。Windows 按上面的 NTFS 专项单列。真实打包应用、其他挂载类型及非协作进程并发变化仍待验。

# A2 文件身份、版本与恢复契约

2026-12-29 · 实现与验收清单 · 三平台开发版证据与待验边界

[版本比较](../../../src/vs/platform/ai/common/fileIdentity.ts)和[本地探测](../../../src/vs/platform/ai/node/fileIdentity.ts)分别处理身份与版本。[专项测试](../../unit/ai/fileIdentity.test.ts)在 macOS 上验证连续保存、替换、缺失目标和更换工作区根等情况。探测器只返回当前作用域的比较值，不提供写入权限。目录项可能在操作期间变化，本阶段的路径核对无法提供原子提交保证。Windows x64 本地 NTFS 已接入原生文件助手。Ubuntu 与 Windows 托管运行器已执行开发版检查，见下方平台记录。其他文件系统、虚拟提供方完整适配及安装包仍待验。

**同一个已授权对象可以有多个内容版本。** 身份决定能否继续读写，版本决定上次生成的改动是否仍然适用。只有前者成立，才允许自动重读并生成新差异。整次任务撤销可以覆盖同一对象的后续编辑，仍须核实授权范围和任务归属。

## 现有入口

[原生文件助手及限制](../../../native/ai-file/README.md) · [主进程授权](../../../src/vs/code/electron-main/app.ts) · [请求核验](../../../src/vs/platform/ai/node/workspaceFile.ts) · [工作台适配](../../../src/vs/workbench/contrib/aiDiffApply/browser/studioFileEdits.ts)

| 操作 | 代码与当前行为 | 需要补齐 |
| --- | --- | --- |
| 主任务与子任务 | [主任务](../../../src/vs/platform/ai/browser/aiAgentService.ts)和[子任务](../../../src/vs/platform/ai/browser/subAgentManager.ts)共用同根任务的文件观察与确认状态。隔离工作树另由[主进程](../../../src/vs/platform/ai/node/worktreeGrants.ts)核对来源、目录身份与授权有效期。 | 隔离工作树创建与回收仍须真实 Git 联测。多个根重名按 B5-02 选择。 |
| 读取 | [文件工具](../../../src/vs/platform/ai/browser/toolExecutor.ts)核对原路径、真实路径和已观察的身份。macOS、Linux 和 Windows x64 对受支持的本地文件通过原生句柄读取。文本优先使用未保存编辑器的当前文档。 | 继续验证不同文件系统和编辑器的身份语义。Windows 共享盘和其他文件系统不在此次接入范围内。 |
| 写入、创建、局部编辑 | 磁盘有新版本时[保守合并](../../../src/vs/platform/ai/common/rebaseEdit.ts)并[重审差异](../../../src/vs/workbench/contrib/aiDiffApply/browser/studioEditReview.ts)，重叠冲突要求重新读取和提交。新文件绑定父目录探测结果，独占发布。未保存编辑只进文档模型，相关差异只在内存保留。 | 原地更新不提供跨进程原子版本比较与写入。崩溃恢复、条件删除和首次任务快照仍需实现或验证。 |
| 写入失败后的补偿 | [工具补偿](../../../src/vs/platform/ai/browser/toolExecutor.ts#L458)会保留恢复副本并比对内容。[主进程 IPC](../../../src/vs/code/electron-main/app.ts#L619)调用 [`restoreRollbackFile`](../../../src/vs/platform/ai/node/restoreRollbackFile.ts#L13)，用同目录硬链接或独占复制恢复空缺目标。 | 绑定本次实际写入的对象及版本，只补偿自己的修改。差异登记与异步持久化失败要分别记录。不能安全恢复时保留恢复材料并报告路径。 |
| 逐项审查 | [`DiffApplyController`](../../../src/vs/workbench/contrib/aiDiffApply/browser/diffApplyController.ts#L70)按组逆序撤销，校验别名、未保存编辑与文本锚点。接受只改状态。[差异记录](../../../src/vs/workbench/contrib/aiDiffApply/browser/diffStore.ts#L122)异步保存。 | 逐项撤销仍保护用户后续修改。已有 [`applied` 差异](../../../src/vs/platform/ai/common/aiTypes.ts#L300)代表已经写入，不能承载待确认的新预览。 |
| 整次任务撤销 | [工具栏命令](../../../src/vs/workbench/contrib/aiDiffApply/browser/diff.contribution.ts#L86)默认选择一组待审改动。[通用聊天检查点](../../../src/vs/workbench/contrib/chat/browser/chatEditing/chatEditingSession.ts#L414)另有快照恢复入口。 | 两条现有路径都没有证明覆盖同一任务的全部实际写入。需要独立的任务变更记录，含已接受的改动、子任务及能核实归属的命令写入。 |
| 附件与其他读取 | [显式附件](../../../src/vs/workbench/contrib/aiChat/browser/studioAttachments.ts)按 URI 读取选区或有界文件内容。[项目规则](../../../src/vs/platform/ai/common/projectRules.ts)、[补全](../../../src/vs/platform/ai/browser/aiCompletionService.ts)和[索引](../../../src/vs/platform/ai/browser/aiIndexService.ts)有独立入口。 | 用户选定的外部附件只授权本次读取，不能据此扩大工作区写权限。各入口分别核对范围与版本，文件工具的通过结果只覆盖实际接入方。 |

## 句柄能力与边界

桌面本地请求经[工作台磁盘提供方](../../../src/vs/workbench/services/files/electron-browser/diskFileSystemProvider.ts#L45)、[IPC 客户端](../../../src/vs/platform/files/common/diskFileSystemProviderClient.ts#L164)到[磁盘提供方](../../../src/vs/platform/files/node/diskFileSystemProvider.ts#L351)。[提供方接口](../../../src/vs/platform/files/common/files.ts#L745)已有 `open/read/write/close`，数字标识由提供方解释。接口未约定目录句柄、按句柄取身份或按预期版本提交。磁盘写模式的 `open` 可在返回前截断内容，不能用来做无损探测。

[文件服务](../../../src/vs/platform/files/common/fileService.ts#L367)将创建预检与写入分开。[现有版本检查](../../../src/vs/platform/files/common/fileService.ts#L500)使用时间和大小，无法证明字节一致。[可选原子写入](../../../src/vs/platform/files/node/diskFileSystemProvider.ts#L244)允许在满足条件时用临时文件替换目标。替换过程的原子性和“被替换的仍是预期版本”须各自验证。

按实际提供方协商能力。保留 URI 的 scheme、authority 和提供方实例，避免将远程资源的 `fsPath` 交给本机文件服务。[远程提供方](../../../src/vs/workbench/services/remote/common/remoteFileSystemProviderClient.ts#L35)需要在远端实现等价校验。[内存提供方](../../../src/vs/platform/files/common/inMemoryFilesystemProvider.ts#L55)也提供数字句柄，[浏览器提供方](../../../src/vs/platform/files/browser/htmlFileSystemProvider.ts#L425)可使用 Web 文件句柄，二者都需独立声明能力。缺少所需保证时，明确报告不支持该操作。已授权的编辑器选区仍可按原范围使用，不能从中推导磁盘写权限。

## 最小接口与接入顺序

以下是建议的接口语义。原生句柄只留在拥有文件系统访问权的进程。工作台负责文档模型和用户决定。工具或模型不能自行提交绝对路径、版本号或确认标志来取得权限。

| 顺序与接口 | 输入、结果及必须维持的条件 |
| --- | --- |
| 1 · `inspect` | 由可信工作台传入会话、任务、根 URI、相对路径、用途和允许范围。原生侧核实根、父目录、最终对象及文件类型，在一次操作中持有句柄、读取并复核，返回受限内容及不透明引用。新目标记录父目录身份、名称和不存在状态。不同授权根之间的合法别名要保留实际归属。 |
| 2 · `prepare` | 使用读取时的引用与本次编辑意图。磁盘版本包含存在状态、对象身份、保存代次及原始字节摘要。编辑器版本包含 URI、模型实例、[`getVersionId()`](../../../src/vs/editor/common/model.ts#L773)、[未保存状态与编码](../../../src/vs/workbench/services/textfile/common/textfiles.ts#L51)、换行和内容。预览绑定这些版本、目标和准确的拟应用差异。 |
| 3 · `commit` | 在实际应用点核对权限、对象、版本和预览绑定。磁盘操作把最终解析、校验和条件提交放在同一受控操作内。创建逐级核实允许建立的父目录并独占创建。编辑器操作在同一模型上同步复核并应用已审阅编辑。仅成功后返回实际路径、变更类型和新版本。 |
| 4 · `restore` | 接受可信的补偿记录、逐项审查标识或用户主动选择的整次任务标识。只从受保护记录查找目标，复用同一身份检查。按文件返回已恢复、未处理及原因。 |

**对象连续性。** 根、提供方、父目录、实际目标和授权范围须匹配。路径相同、内容相同或时间戳相同都不足以证明连续性。编辑器的一次合法保存可能替换底层文件。只有可信保存流程将旧对象、本次保存及新对象关联起来，才更新绑定并按新版本处理。[保存事件](../../../src/vs/workbench/services/textfile/common/textfiles.ts#L388)可用于失效通知，事件本身不足以证明归属。无法核实时停止操作，身份不符不得返回新对象内容。

**生命周期。** 预览等待期间仅保留受限引用和受保护快照，提交时重新取得并核实句柄。取消、窗口关闭、切换授权根或提供方变更时使引用失效，释放句柄和临时资源。重启后从任务记录重新验证授权与身份。诊断只保留操作、状态和必要定位信息，不输出文件正文或恢复材料。

**操作结果。** 保持现有 [`ToolOutcome`](../../../src/vs/platform/ai/common/toolRuntime.ts#L14)。额外区分身份不符、版本已变、文档待确认、目标已存在、提供方不支持、写入失败和恢复未完成。只有版本变化且身份仍成立时才自动重读。已提交的修改应据实登记，不能因随后取消而报告未写入。

## 写入与撤销决策

| 场景 | 约定行为 |
| --- | --- |
| 已授权、已保存且版本未变 | 用户明确要求的普通编辑或重写直接完成。目标仍不存在时按 A4-01 创建普通源文件。按实际结果列出路径。 |
| 同一对象已有新保存版本 · A2-01 | 丢弃旧差异，自动读取最新版本并重新生成差异。只有用户确认新差异后才写入。期间再次保存会使旧确认失效，重新进入此流程。拒绝或仅预览时不写入。 |
| 编辑器有未保存修改 · A2-02 | 以未保存的当前文档为基准。确认时复核模型实例、版本、磁盘状态与授权，只向编辑器[应用所审阅的修改](../../../src/vs/editor/common/model.ts#L1252)，保留未保存标记，不主动保存。模型被关闭、换版或另有编辑时使旧确认失效。 |
| 逐项撤销 | 校验目标和改动版本，存在冲突时保留原内容与待审状态，不使用整次任务的覆盖规则。 |
| 用户主动撤销整次任务 · B5-01 | 在入口说明会覆盖后续编辑。对实际改动的每个文件，恢复首次修改前的磁盘字节、存在状态、文档内容及未保存状态。移除任务新增文件，恢复任务删除文件。后续保存和未保存编辑均被覆盖。身份、归属或快照不足时单列原因，不宣称全部成功。 |

首次真实修改前保存两份状态，预览不占用首次修改记录。先持久化受保护的修改前快照，再提交并记录实际结果。后续写入只追加结果，不覆盖最初快照。按所属任务、根和实际目标合并多次改动。二进制文件保留原始字节，文本保留编码、BOM 和换行。命令写入需要独立的归属及修改前证据，不能仅凭工作区 Git 差异纳入撤销。

## 平台评估

下列系统接口是实现候选。需分别证明对象身份、父目录约束、独占创建、已有文件的条件更新和失败恢复。仅持有旧文件句柄无法证明提交时目录项仍指向它。不能满足条件的文件系统应明确列出未支持的操作。

| 平台 | 可评估的原生能力 | A2 状态 |
| --- | --- | --- |
| macOS | Apple 的 [`openat`](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/sys/fcntl.h)、[`fstat`](https://developer.apple.com/library/archive/documentation/System/Conceptual/ManPages_iPhoneOS/man2/fstat.2.html) 和 [`renameatx_np`](https://github.com/apple-oss-distributions/xnu/blob/main/bsd/sys/stdio.h)。评估目录相对操作、设备与文件标识、独占发布。 | arm64 开发版已验证目录句柄、独占创建、持有文件描述符的更新与真实编辑器联动。安装包待验。 |
| Linux | [`openat2`](https://man7.org/linux/man-pages/man2/openat2.2.html) 可约束目录相对解析。[`renameat2`](https://man7.org/linux/man-pages/man2/rename.2.html) 的独占发布能力取决于文件系统。 | [Ubuntu 22.04 x64](https://github.com/universeMmm/ai-studio/actions/runs/52579982096/job/162694078251) 临时目录已通过原生助手回归。其他挂载类型待验。WSL 结果只归 Linux。 |
| Windows | [Windows 文件助手](../../../native/ai-file/windows.cpp)使用 [NtCreateFile](https://learn.microsoft.com/en-us/windows/win32/api/winternl/nf-winternl-ntcreatefile) 逐层取得目录与目标句柄，核验卷和文件标识、元数据与版本。以独占名称创建新文件，已有文件通过已核对的句柄原地更新或移除。 | [Windows Server 2022 x64](https://github.com/universeMmm/ai-studio/actions/runs/52579982096/job/162694078442) 的 MSVC 构建、NTFS [原生测试](../../unit/ai/nativeFileWindows.test.ts)和路径专项共 19 项通过。Windows 11 桌面和安装包待验。 |

## 验收矩阵

2026-12-15 的 macOS arm64 开发版已运行[原生文件测试](../../unit/ai/nativeFile.test.ts)、[版本与确认测试](../../unit/ai/versionedEdits.test.ts)及[真实桌面测试](../ai-workbench/README.md)。独立测试使用实际临时目录或内存提供方，桌面测试执行真实 IPC、Monaco 差异与工作台命令。矩阵中的目标分别验收。

[2026-12-29 托管开发版](https://github.com/universeMmm/ai-studio/actions/runs/52579982096)在 macOS 15 Intel、Ubuntu 22.04 Xvfb 和 Windows Server 2022、2025 上分别执行单根 15 组和多根 16 组编辑器场景。使用实际文件、IPC 和编辑器模型，模型响应来自回环服务。部分桌面作业在其他步骤失败或被取消，不能据此认定整套桌面验收通过。

| 用例 | 现有测试依据 | 新契约验收要求 |
| --- | --- | --- |
| 普通读取、创建、编辑、真实路径与别名 | [真实磁盘夹具](../../unit/ai/toolExecutor.test.ts#L340)、[附件选区](../../unit/ai/explicitAttachments.test.ts#L84) | 授权内普通文件可用，身份不符时无正文返回，范围外对照文件字节不变。新目标已出现时不覆盖。 |
| 连续保存两次 | [编辑冲突基线](../../unit/ai/editReview.test.ts#L102) | 两次都自动生成新差异。初次预览、过期确认或拒绝都不改文档与磁盘。仅最后一版确认可提交。 |
| 用户另有未保存的一行 | [工作区别名和未保存保护](../../unit/ai/editReview.test.ts#L170) | 新差异包含用户改动。拒绝保留用户原编辑，确认后文档含双方改动且仍未保存。用户保存后才更新磁盘。 |
| 补偿与逐项撤销 | [写入失败恢复](../../unit/ai/toolExecutor.test.ts#L144)、[逐项撤销](../../unit/ai/editReview.test.ts#L73)、[审查状态](../../../src/vs/workbench/contrib/aiDiffApply/test/browser/diffStore.test.ts#L19) | 不覆盖其他修改。冲突、取消和持久化失败均可区分，恢复材料可定位，句柄和临时文件得到处理。 |
| 多根、多来源、整任务撤销 | [当前组级撤销](../../unit/ai/editReview.test.ts#L93)仅提供部分基线 | 两根同名文件先选择目标，经主任务、子任务及命令改动，重启后撤销。分别比对首次修改前后的两份状态、文件存在性、另一根的独立编辑和逐文件结果。 |
| 虚拟或能力不足的提供方 | [真实路径不可用](../../unit/ai/editReview.test.ts#L197)、[非本地附件](../../unit/ai/explicitAttachments.test.ts#L193) | 保留原 URI 和提供方，不能转为本地路径执行。报告未支持的能力，独立工作仍可继续。 |

每个平台分开记录提交、系统与架构、文件系统或提供方、工作台版本、操作结果及失败原因。区分内存测试、真实磁盘、真实桌面和未执行。A1 的命令沙箱报告不计入本表。

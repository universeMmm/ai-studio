# macOS 交付与安装复验

`npm run package:mac` 默认不提交公证。没有 `CODESIGN_IDENTITY` 时只做本地临时签名。已有 DMG、同名摘要或公证记录都会阻止覆盖。仅运行 `node --test test/integration/ai-package/macos-notary.test.mjs` 可离线核对分支和失败条件，测试不会使用真实凭据。

## 发布机

由发布负责人核对构建来源、产品标识、证书归属和对外提交授权。按 [Apple 公证说明](https://developer.apple.com/documentation/security/notarizing-macos-software-before-distribution) 在受保护的 Mac 上配置 Developer ID Application 以及 notarytool 钥匙串凭据。只向受信任的发布任务提供 `CODESIGN_IDENTITY` 和 `AI_STUDIO_NOTARY_PROFILE`。后者是已保存的配置名称，禁止将密码或私钥放入仓库、参数或日志。请使用与仓库一致的 Node.js 和提供 notarytool、stapler 的 Xcode 命令行环境。

以下命令会上传 DMG 到 Apple。仅在明确批准的发布任务上运行，并将版本变量设为未使用的版本。

```sh
npm run package:mac -- --notarize --version="${RELEASE_VERSION:?}"
```

1. `--version` 指定发布标签，只影响镜像名称和记录。签名前以及复制到暂存目录后分别核对应用内版本、产品标识、当前仓库提交及可执行文件架构。使用经确认的全新检出目录，提交标识本身不能证明工作区干净。签名工具依次处理内嵌组件和应用。打包前检查暂存副本的深度签名、团队、时间戳、增强运行时及包标识。
2. 给磁盘镜像签名并核对团队。提交后记录返回的 ID。等待和独立查询的结果必须均为 Accepted，ID 和文件名必须一致。等待期间镜像摘要改变会阻断装订。
3. 装订并验证票据，再核对镜像、签名和 Gatekeeper。归档 `.build/release/` 下同名的 DMG、`.dmg.sha256` 及 `.dmg.notarization.json`。记录区分提交前和装订后的摘要，以及应用的 CodeDirectory 哈希。安装验证此时仍是 `not-run`。
4. 中断时保留提交 ID，在受保护的发布机上用 notarytool info 或 log 核对该次提交。任何步骤失败都不能发布。保留失败文件供追查，下一次构建使用独立版本。没有提交 ID 时先核对发布账户记录，避免反复上传。

## 干净 Mac

从可信渠道独立取得最终校验值和对应发布记录。在同架构的干净 Mac 上用正常下载路径获得原始 DMG，保留隔离属性。核对版本和摘要，挂载、拖入 Applications、卸载镜像，从访达首次打开应用，记录系统版本、首启提示和结果后退出。安装测试不能证明首次下载、拖入和首启过程，需另外保存这些记录。

在同一发行版的测试仓库中安装好依赖，将 `STUDIO_TEST_DMG` 指向下载的镜像，同目录保留同名公证记录。执行下列步骤。

```sh
STUDIO_TEST_DMG="${DOWNLOADED_DMG:?}" npm run test:ai:package
```

该模式固定核对 `/Applications/AI Studio.app`，启动前复验 DMG 摘要、票据、团队、应用签名及两个 Gatekeeper 目标。测试仓库提交、应用内版本、架构和应用进程路径也必须一致。测试使用临时配置与本地服务。核对退出码及本轮 `.build/ai-package/packaged-report.json` 中的 `success`、`release` 和 `checks`，报告包含本机路径，仅用于内部验证。单独设置 `STUDIO_TEST_APP` 只进行指定应用冒烟，缺少对应镜像证据。

另在同一已安装程序里打开临时项目，在源文件中写入唯一的合成标记，打开「本轮输入 → 代码索引」，启用索引并更新。核对状态、包含的文件和检索到的标记。保存修改后再次更新，核对新标记替换旧标记，退出重开后再次检索。记录所用本地模型、索引模式、实际返回路径及失败信息。开发版的 `test:ai:index` 结果不能作为这一项的证据。

# 候选包复核与撤回

在交付前复核同一份安装包是否有对应的签名、安装和桌面测试记录。命令只读取本地材料并保存私有记录，不上传安装包、不申请签名、不创建 Git 标签。所有输出均标记 `releaseEligible: false`。记录一致仍需核实材料来源、干净系统验收、[支持范围](../../../README.md#平台支持)和发布授权。

## 在开发环境测试流程

```sh
npm run test:ai:release
```

测试使用临时合成文件，覆盖签名失败、仅重试失败架构、重复运行、变更文件与撤回。普通 [CI](../../../.github/workflows/ai-ci.yml) 只归档这组测试的文本日志。测试成功只表示流程按预期执行。

## 在受信任的 Mac 上复核候选包

1. 在独立、干净的检出目录按[交付与安装复验](macos-release.md)完成构建和签名。保留生成的 DMG、同名 `.sha256` 和 `.notarization.json`，三个文件放在同一目录。不要重新打包。
2. 在干净的测试机上复验实包。按上述说明使用 `STUDIO_TEST_DMG` 模式，单独保存本次成功生成的 `packaged-report.json`。仅指定 `STUDIO_TEST_APP` 或重新使用旧报告无法复核。报告可能包含本机路径，请留在受控环境中。
3. 在同一候选提交的仓库根目录运行下列命令。将 `RELEASE_VERSION` 设为打包时的标签文本，不含开头的 `v`。将 `DOWNLOADED_DMG` 和 `SMOKE_REPORT` 指向前两步的文件。为所有架构和所有重试指定同一个持久化私有目录 `REHEARSAL_LEDGER`，与待检查文件分开保管。

```sh
npm run release:ai:rehearse -- verify \
  --tag "v${RELEASE_VERSION:?}" --target darwin-arm64 \
  --dmg "${DOWNLOADED_DMG:?}" --smoke "${SMOKE_REPORT:?}" \
  --ledger "${REHEARSAL_LEDGER:?}"
```

命令读取本机 Git HEAD 和该提交的产品元数据。已有本地标签必须指向该提交。无本地标签时只记录拟用标签，不查询远端。应用内版本和文件名里的发布标签分别校验。命令重算最终镜像、校验文件、公证记录、冒烟报告四份文件的 SHA-256，再核对签名团队、公证提交、应用签名摘要及安装测试结果。公证前上传文件的摘要可能与附加票据后的 DMG 不同。

同一标签目录的 `candidate.json` 固定提交与应用版本，每个架构有独立的复核记录。首次写入返回 `recorded`。再次执行仍需提供所有原件，四份文件逐字节相同才返回 `reused`。若同一标签下某个架构首次复核失败，修正后只需重跑该架构。已经记录过的文件或报告发生变更时需换用新标签。退出码非零或 `blocked` 表示本次复核失败。旧记录仅供追溯。

## 撤回同一目录中的候选版本

```sh
npm run release:ai:rehearse -- withdraw \
  --tag "v${RELEASE_VERSION:?}" --ledger "${REHEARSAL_LEDGER:?}"
```

撤回会写入 `withdrawn.json`，原有证据保留。重复撤回结果相同，该目录下所有架构的后续复核均会拒绝此标签。省略 `--ledger` 时默认写入本地临时构建目录，清理或切换目录会丢失历史约束。撤回仅在同一份记录中生效，不能撤销外部发布。

目前 `darwin-arm64` 和 `darwin-x64` 可离线核对材料。Intel Mac 尚无实机验收。[`win32-x64`](windows-internal.md) 的内部未签名包与 [`linux-x64`](linux-deb.md) 的静态检查报告均会被拒绝，需分别补交签名或渠道验证与实际安装回归。

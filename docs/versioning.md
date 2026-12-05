# 版本、分支与发布规则

## 当前快照（2026-12-05）

| 层级 | 当前值 | 说明 |
| --- | --- | --- |
| 工作树桌面版本 | `1.3.0` | `package.json` 与 `package-lock.json` 已同步；1.3.0 开发中（P0 修复 + 会话折叠） |
| HEAD 桌面版本 | `1.2.0` | 当前提交 `afce1c9` 的 `package.json` |
| 最新 Git 标签 | `v1.2.0` | annotated tag“1.2.0 全功能版”，指向 `4238f49` |
| `origin/main` | `afce1c9` | 与本地 HEAD 一致；比 `v1.2.0` 多 3 个提交（ci/architect 修复） |
| 当前分支 | `feat/chain-merge` | 与 `origin/main` 一致，工作树有未提交的 1.3.0 改动 |
| Android | `versionName=1.0.0`、`versionCode=1` | 与桌面版本不一致，发布前必须处理 |
| 本地安装包 | 只有 1.1.0 本地演练 | 没有 1.2.0/1.3.0 安装包、APK 或 macOS/Linux 产物证据 |

结论：**1.2.0 已经打了 annotated 标签并在 `origin/main` 上，属于已发布版本**；当前工作树是 1.2.0 之后的 1.3.0 开发线（包含链路 P0 修复与会话折叠），尚未打标签或出安装包。

## 为什么看起来混乱

1. **版本号先于发布提交变化**：工作树已改成 1.2.0，HEAD 仍是 1.1.0。
2. **标签落后于功能分支**：唯一标签是 1.0.0，1.1.0 只有本地安装演练，1.2 更没有标签。
3. **分支职责重叠**：`fix/full-review` 承担了 1.2 集成；`feat/chain-mode` 又有一套未合并的完整链路后端。
4. **产物目录被当成临时工作区**：`release-current`、`release-build`、`release-staging`、`release-tmp` 同时存在。
5. **文档混写了设计目标和当前事实**：旧 roadmap、plan、Compose spec 与 progress/verification 多头维护。

## 版本源

### 桌面端

- `package.json.version` 是桌面版本源。
- `package-lock.json` 根版本必须与 `package.json` 一致。
- 升级时统一执行，例如：

  ```powershell
  npm version 1.2.0 --no-git-tag-version
  ```

  然后检查 diff、提交；不要在这一步自动打标签。

### Android

Android 目前独立维护 `versionName/versionCode`，不与桌面版本自动同步。发布前必须明确：

- `versionName` 与桌面版本一致。
- `versionCode` 使用单调递增整数，具体映射规则在首次 Android 发布前确定。
- 当前 `1.0.0/1` 是未发布基线，不能直接假设历史设备版本。

### Git 标签

- 正式标签统一为 annotated `vMAJOR.MINOR.PATCH`。
- 只能从干净、已提交、通过发布门禁的 commit 创建。
- 不给脏工作树打标签；没有完整 provenance 不补打 `v1.1.0`。
- README、CHANGELOG、verification 中的版本必须能从 tag/commit 追溯。

## 分支规则

| 分支 | 当前定位 | 建议 |
| --- | --- | --- |
| `main` | 唯一正式发布主线 | 保持可发布；只接受 reviewed merge |
| `fix/full-review` | 当前 1.2 集成分支 | 1.2 验收完成后合入 `main`，然后退役 |
| `feat/chain-mode` | 完整链路后端功能分支，关联 `.worktrees/chain-mode` | 与当前 renderer 链路实现二选一或合并后退役，不能长期双事实源 |
| `feature/general-agent-runtime` | 已包含在 `origin/main` | 确认无未合并工作后可删除 |
| `master` | 已包含在 `origin/main` 的旧主线 | 确认无用途后退役，不再作为开发入口 |

日常开发：

- 新功能从 `main` 创建 `feat/<short-name>`。
- 修复从 `main` 创建 `fix/<short-name>`。
- 发布候选如需独立分支，使用 `release/<version>`；本仓库当前未强制要求。
- 不在 `main` 上直接开发，不长期保留“什么都做”的集成分支。

### Chain 分支必须处理的决策

当前 `fix/full-review` 的 Chain 页面直接运行 `prototypes/chain-workspace` 中的 renderer 实现；`feat/chain-mode` 的 `ccd7285` 则新增了 `src/main/chains/**`、`src/renderer/src/components/chain/**` 和完整测试。两套实现不能同时作为长期架构。

发布 1.2 前必须选择：

1. 以 `feat/chain-mode` 的完整后端为主，merge/cherry-pick 到 1.2 集成分支并重新验收；或
2. 明确 1.2 只发布当前 renderer 链路 MVP，将完整后端留在后续版本。

在决策前不要删除 `.worktrees/chain-mode`，也不要给 1.2 打“链路完整交付”的标签。

## 目录与产物规则

| 目录 | 性质 | 是否提交 |
| --- | --- | --- |
| `src/`、`android/app/src/`、`tests/`、`scripts/` | 源码与测试 | 是 |
| `build/icon.ico`、`build/icon.png` | electron-builder 资源 | 是 |
| `package-lock.json` | 依赖锁 | 是 |
| `release/` | electron-builder 当前输出 | 否 |
| `release-1.1.0/` | 本地历史安装包归档 | 否 |
| `release-current/` | 另一份较新的 1.1.0 安装包 | 否 |
| `release-build/`、`release-tmp/`、`release-staging/` | 打包中间件 | 否，可清理 |
| `.worktrees/chain-mode/` | 活动源码工作树 | 否，但不能当缓存直接删 |
| `node_modules/`、`src/renderer/dist/`、`android/app/build/` | 依赖/构建输出 | 否 |
| `.mimocode/`、`.playwright-mcp/`、`.zcode/`、`ui*.xml` | 本地工具缓存/临时文件 | 否 |

正式制品应放在仓库外的不可变存储或 CI artifact，并按 tag 保存。仓库内只保留构建配置和文档，不提交大型安装包。

## 发布门禁

只有以下条件全部满足，才创建 `v1.2.0`：

- [ ] 当前 1.2 工作树改动已审查并提交，工作区干净。
- [ ] Chain 两套实现已完成取舍，分支收敛到 `main`。
- [ ] `package.json`、lock、Android `versionName/versionCode` 一致或按明确规则映射。
- [ ] `npm run check` 通过。
- [ ] `npm run test:e2e` 通过。
- [ ] `npm run scan:secrets` 通过。
- [ ] `npm run audit:deps` 与 `npm run sbom` 有新鲜结果；已知风险已记录。
- [ ] Android JVM 测试、debug APK、模拟器/真机 HTTPS 配对 smoke 有结果。
- [ ] 真实 Electron/preload/fake-sidecar E2E 有结果。
- [ ] Windows NSIS 从干净 tag 构建，安装、升级、卸载、N-1 回滚有结果。
- [ ] 官方技能市场真实 HTTPS 源、生产公钥、下载/验签/安装有结果，或明确保持关闭并记录阻断。
- [ ] 更新 feed 的文件名、URL、SHA-512、size 与实际制品一致，并完成下载验证。
- [ ] README、CHANGELOG、progress、verification 已同步。

## 当前发布链路的问题

- `npm run dist` 只做本地检查、打包和 SHA256 清单；CI 没有打包、打 tag 或发布 job。
- CI 当前只覆盖 `main`、`master`、`feature/**` 和 PR，不包含 `fix/**`、`feat/**`、`release/**`；修改前需确认触发范围。
- 历史 `release/latest.yml` 指向 `lian-code-Setup-1.1.0.exe`，实际文件是 `lian code Setup 1.1.0.exe`，文件名不一致。
- 历史 `release/` 不完整，`SHA256SUMS.txt` 仍引用已不存在的 `win-unpacked/resources/app.asar`。
- 没有代码签名证书和实际更新源，当前不能宣称自动更新可用。

## 发布产物 manifest

每个正式版本至少记录：

```text
version:
tag:
commit:
platform:
build_command:
verification_commands:
test_counts:
artifact_path:
sha256:
sha512:
signed: true|false
known_risks:
not_run:
```

详细执行结果写入 `docs/roadmap-<version>/verification.md`，不要只写在聊天记录里。

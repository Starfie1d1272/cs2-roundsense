# 更新日志

本文件记录 RoundSense 的重要变更。

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [Unreleased]

## [0.1.4] - 2026-12-19

### 新增

- **Windows 免管理员安装版与自动更新**：新增基于 Tauri v2 官方 NSIS（`currentUser`）的安装包与 `tauri-plugin-updater` 签名自动更新，支持 R2 主源与 GitHub 备用源回退、绑定签名的版本校验（`requireSignedVersion: true`）以及独立的本地启动更新页。手动便携 ZIP 仍保持不自动更新（通过 `portable.marker` 区分）。
- **对局安全与交接保护**：启动与后台共用安装门禁，仅在未检测到 `cs2.exe` 且 sidecar 无在途设置/GSI 写入时执行覆盖安装；交接前停止 sidecar 并释放端口，失败时恢复旧版可用界面，并记录结构化更新日志（`%LOCALAPPDATA%\RoundSense\logs\updater.log`）。
- **正式签名发布链路**：新增受保护的 `release` workflow，按 tag 与提交 SHA 校验后单次构建并回读验证 R2 与 GitHub 版本化资产，再串行推广 `latest.json`。

### 调整

- 升级 GitHub Actions（消除 Node 20 弃用警告）、JS/Node/pnpm 工具链依赖与 Rust crate（含 `windows-sys` 0.101 适配）。
- 拆分 PR 快速 CI 与 Windows 全量 NSIS 资格验收 workflow。

## [0.1.3] - 2026-12-08

### 修复

- **手枪局后建议**：依据 GSI 已确认的手枪局胜方及时刷新次局购买建议；结果迟到时仍保留冻结时间锁定的开局经济与装备。

### 调整

- 更新 CS2 公共游戏数据与 GSI 协议包。

## [0.1.2] - 2026-11-30

### 修复

- **经济预测**：修正获胜回合后的连败计数变化，使后续败局奖励和经济预测符合游戏规则。
- **GSI 兼容性**：兼容旧版配置文件的缩进；避免观战队友时混入其装备，并在新回合或玩家身份变化时清理上回合装备记录；改进未知炸弹状态的识别。
- **桌面壳可靠性**：HUD 窗口几何调整失败后会自动重试，不再永久错位；显隐改用无激活的 `SetWindowPos`，混合 DPI 下按物理像素对齐，并过滤 CS2 的弹窗与工具窗口，减少抢焦点和错位风险。
- **Steam 自动发现**：改用结构化 KeyValues 解析，兼容新旧 `libraryfolders.vdf` 与 `appmanifest_730.acf`；已保存路径失效时自动重新发现并回写，单个损坏文件不再中断其他 Steam 库。
- **配置自愈**：备份清单缺失或损坏时根据磁盘配置与既有原始备份重建记录，不会把当前生成的配置冒充历史原件。

### 调整

- 游戏数据与 GSI 协议迁移至 `@cs2-toolkit/game-data` 和 `@cs2-toolkit/gsi` 公共包，统一经济规则数据来源。
- GSI 录制器在写入失败或队列溢出时报告失败，避免将不完整录制视为成功。
- 中英文 README 新增 Major 经济机制可视化，展示手枪局后购买、头盔、道具和加时赛经济数据。

## [0.1.1] - 2026-11-28

### 调整

- 更新桌面端应用与系统托盘图标（`icon.png`、`icon.ico`），补充品牌标识（`logo.svg`）与仓库分享封面（`social-preview.png`）。
- 重写中英文 README，内嵌产品演示视频，补充更新日志与版本徽章。

## [0.1.0] - 2026-11-28

首个公开 Windows 便携版。

### 新增

- **冻结时间局内经济 HUD**：显示当前局势下的购买方案（`全起`、`强起`、`半起`、`ECO`、`起 AWP`）、具体花费或半起上限、CS2 武器/护甲/道具图标，以及按颜色分级的常规败局下回合现金预测。
- **开局锁定与自动隐藏**：每回合冻结时间锁定开局方案，买枪过程中保持稳定；解冻约 5 秒后、切出游戏、观战或手枪局时自动隐藏。
- **三种经济角色**：支持 `步枪手`、`狙击手` 与 `Jame 攒狙` 策略。
- **Policy V3 经济推荐引擎**：基于 IEM Cologne Major 2026（202 张图）定型，并在 PGL Singapore Major 2026 Stage 1（53 张新图）完成零调参盲测。
- **设置与离线预览工作台**：预览窗口跟随实际游戏分辨率缩放，内置亮/暗图场景，支持实时调整位置、缩放与透明度。
- **一键安装 CS2 GSI 配置**：自动发现 Steam / CS2 目录，备份原有配置并写入本地只读 GSI 配置（`127.0.0.1:3001`）。
- **Windows 便携桌面包**：基于 Tauri v2 的单实例桌面宿主，内置 Node Sidecar，支持系统托盘驻留、鼠标穿透叠层及退出时自动回收后台进程。

[Unreleased]: https://github.com/Starfie1d1272/cs2-roundsense/compare/v0.1.4...HEAD
[0.1.4]: https://github.com/Starfie1d1272/cs2-roundsense/compare/v0.1.3...v0.1.4
[0.1.3]: https://github.com/Starfie1d1272/cs2-roundsense/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/Starfie1d1272/cs2-roundsense/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/Starfie1d1272/cs2-roundsense/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/Starfie1d1272/cs2-roundsense/releases/tag/v0.1.0

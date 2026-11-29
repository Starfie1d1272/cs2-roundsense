# ADR-0001：技术栈选择

- 状态：已采纳（2026-08-06）
- 背景：用户已有 cs2-demo-format 与 cs2-demo-analysis-kit，均使用 pnpm workspace + TypeScript 5 + vitest + zod。要求"能够复用时保持一致，不要为了个人偏好引入新的工具链"。
- 决策：
  - 包管理器 pnpm（workspace `apps/*` + `packages/*`）；
  - TypeScript 7 strict，`moduleResolution: Bundler`，`noEmit`，单根 tsconfig 覆盖全部包（cs2-demo-format 同款做法）；
  - 测试 vitest 5（node 环境，`**/*.test.ts` 与源码同目录）；
  - schema zod 4；v3 ZIP 解析直接复用 `cs2-demo-format@3.1.0`（npm 已发布），不 fork 不重写；
  - 无 eslint/prettier（与现有两个仓库一致），静态检查 = `tsc --noEmit`；
  - CLI 运行用 tsx（两个现有仓库均用）。
- 备选：Python 侧（cs2df 是 Python）——不选：实时 GSI 接收与状态机在 Node 端与既有 TS 分析栈对齐更顺；Python 仅用于 demo 导出（已在 cs2-demo-format 仓库内）。

# ADR-0002：数据来源与证据分级

- 状态：已采纳（2026-08-06）
- 背景：研究结论必须区分 GSI 直接观测 / 状态差分推导 / 规则估算 / demo 真值；未经验证的结论不得包装成事实。
- 决策：
  - 所有结论写入 docs/assumptions.md，带状态标签 [已证实-来源] / [代码暂定] / [待Windows实测] / [待语料核验] / [未来研究]；
  - 每个信号在 docs/capability-matrix.md 标注证据等级；
  - 经济数值只存在于版本化规则文件（带 sources/verifiedAt/status），代码零魔法数字；
  - 实时链路与离线真值分离：估算器不消费 demo 数据，demo-oracle 不进入实时路径；
  - 原始 GSI payload 脱敏（去 auth）后 NDJSON 落盘，默认 local-first，不上传。
- 后果：任何"精度/延迟结论"必须在 Windows 实验（docs/experiments/c4-latency.md）产出数据后才可写入文档。

# ADR-0003：桌面壳可靠性与 Steam 发现自愈

- 状态：已采纳（2026-11-30）
- 背景：跨仓 Track 5 审计正式取消公共 Rust desktop crate；RoundSense 保持约 900 行被动浮窗定位，只吸收已定位的真实缺陷——几何调整失败后仍写 `last_geometry` 导致永久错位；反复 `window.show()` 在 Tao 0.37.1+ 发 `SW_SHOW` 有抢 CS2 焦点风险，tracker 线程未声明 Per-Monitor V2 DPI，`find_cs2_window()` 未排除 `GW_OWNER` 弹窗与 `WS_EX_TOOLWINDOW`；`onboarding.ts` 用正则解析 VDF 且不兼容旧版 `config/libraryfolders.vdf`。
- 决策：
  - 窗口几何仅在 `set_position` 与 `set_size` 均成功后写入 `last_geometry`；失败保留未收敛状态，交给现有 tracker 下一轮自动重试。
  - HUD 显隐改用 `SetWindowPos(SWP_NOSIZE | SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_SHOWWINDOW / SWP_HIDEWINDOW)`，显隐状态仅在调用成功后更新；保留现有前台窗口判断、鼠标穿透、置顶与显示租约语义。
  - 专用 tracker 线程入口设置 `DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2`；全链路沿用物理像素（`GetClientRect` + `ClientToScreen` + `GetDpiForWindow`），HUD 缩放公式不变，不做二次换算。
  - CS2 窗口候选在现有进程身份、可见性、最小化、前台窗口判断之外补充 `GW_OWNER` 与 `WS_EX_TOOLWINDOW` 过滤。
  - Steam 发现改用无新增依赖的递归 KeyValues 解析（嵌套对象、引号、转义、注释、格式错误），同时读取 `steamapps/libraryfolders.vdf` 与旧版 `config/libraryfolders.vdf`，结构化校验 `appmanifest_730.acf` 的 AppID 与 `installdir`，并验证实际 `cs2.exe` 与 CFG 目录。
  - 安装路径优先级为「有效已保存路径 → 唯一自动发现结果」；保存路径失效时自动重新发现并回写配置，候选路径规范化去重，仅在多个有效安装无法区分时返回 `NOT_FOUND` 走既有手动选择界面。
  - 单个损坏或不可读的 VDF/ACF 只影响对应候选；备份 manifest 损坏时保留 `.corrupt-*` 副本与既有 `.original.cfg`，自动重建可信记录并继续修复；已有 CFG 来源无法确认时先保存为 `.pre-repair.cfg`，恢复所有权以可信备份记录为准，绝不把当前生成配置冒充历史原件。
- 不采用：公共 Rust desktop crate；多安装/旧路径失效即报错阻断；写前写后多次哈希校验；manifest 损坏永久拒绝修复；WebView2 崩溃重建状态机或 Sidecar UUID 握手；隐藏态 WebView2 优化（留待性能证据触发）。
- 后果：Rust 宿主（不含单测）仍约 950 行；GSI 协议与 CFG 生成接口不变，未与 Track 3a 迁移耦合；行为契约由 `apps/roundsense/PRODUCT.md` 与同目录单测承载，仓库暂无 `docs/current` 基线文档，故不新增基线快照。

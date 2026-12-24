# Jellyfish Core 最小系统说明（关于 `robot.profile.json`）

> **重要说明**：目前仓库中 **还没有 `robot.profile.json` 这个文件**。  
> 它是 [../docs/minimal_system_feasibility.md](../docs/minimal_system_feasibility.md) 中**规划的 Phase 2 声明式配置文件草案**（用于未来抽离通用最小系统、方便其他兵种零改动复用内核），并非现阶段已经落地的运行文件。

---

## 1. 为什么现在找不到 `robot.profile.json`？

当前 `Jellyfish_Tuner`（`Host_Win` 分支）仍直接服务于**悬架哨兵（SENTRY）**工程，相关配置目前分散硬编码在以下位置：

| 规划中将由 `robot.profile.json` 接管的内容 | 当前实际所在文件 |
| :--- | :--- |
| 车型 / 板型与编译宏（`SENTRY_CHASSIS_BOARD` / `GIMBAL_BOARD`） | `backend/config_manager.js`（`CAR_MAP`） |
| ELF 观测符号清单与结构体成员偏移（`GIMBAL_EXPRS` / `CHASSIS_EXPRS` / `STRUCT_OFFSETS`） | `backend/elf_inspector.js` |
| 电机与传感器遥测聚合、安全互锁（`ZERO_FORCE`）、双板/小电脑检测 | `backend/calibrator.js` |
| 仪表盘表盘、示波器通道、RAM 热调参项与青春版/完整版页面映射 | `frontend/app.js`、`frontend/index.html` |
| 本机运行配置（工作区路径、工具链路径、上次所选板卡） | `data/config.json`（运行期本地生成，示例见 `config.example.json`） |

---

## 2. 完整可行性报告与演进计划

完整架构图、61 个 RPC 接口分类矩阵、DWARF `-g` 依赖、SWD 带宽边界与分阶段路线图见：

- [../docs/minimal_system_feasibility.md](../docs/minimal_system_feasibility.md)

### 三阶段进度

- **Phase 1（已完成）**：微笑水母图标、青春版 / 完整版一键切换、青春版海底水母 SWD 特效、可折叠侧栏、任务居中聚焦浮层、`PerMonitorV2` 多屏自适应、WebView2 无边框一体化顶栏。
- **Phase 2（待启动）**：从 `backend/calibrator.js` 拆出通用 `session_engine.js`，并将 `elf_inspector.js` 的符号列表正式外置为 **`profiles/sentry.profile.json`**（届时仓库才会出现实际的 `*.profile.json` 文件）。
- **Phase 3（待启动）**：抽离独立 `Jellyfish_Core` 最小系统模板，供步兵 / 英雄 / 工程 / 无人机 / 飞镖直接替换 Profile 与拼装 UI 使用。

---

## 3. 如果你现在就想改其他兵种怎么办？

在 Phase 2 落地前，如果急需给其他兵种临时适配一套上位机，按顺序改这 4 处即可快速跑通监控与热调参：
1. `backend/config_manager.js`：补充该兵种的板型宏与源码回写路径；
2. `backend/elf_inspector.js`：修改 `CHASSIS_EXPRS` / `GIMBAL_EXPRS` 为目标工程 `.elf` 中的全局变量名（编译必须保留 `-g` 调试符号）；
3. `backend/calibrator.js`：按实际电机结构体与安全模式调整 `buildMotorsSnapshot` 与互锁判断；
4. `frontend/app.js`：替换对应的表盘、示波器通道和调参滑块变量名（青春版电机/通信卡会自动复用同一份遥测）。

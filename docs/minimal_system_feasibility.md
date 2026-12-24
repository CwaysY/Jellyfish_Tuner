# Jellyfish Core 最小系统与多兵种复用可行性报告

> **评估对象**：`CwaysY/Jellyfish_Tuner`（分支 `Host_Win`，版本 `v0.4.11`，基准提交 `cee7e5e`）  
> **评估日期**：2026-12-24  
> **文档定位**：技术架构可行性评估与演进蓝图（不改动现有业务代码）

---

## 1. 执行摘要与核心结论

**结论：高度可行，且工程投入产出比极高。**

通过逐模块盘点现有 `D:\Jellyfish_Tuner` 源码可知，本项目在演进过程中已自然形成了**“通用 STM32 SWD 调参基础设施”**与**“悬架哨兵专属标定业务”**两大层次：

- **可零改动或微改复用的通用基础设施**：桌面壳（Edge App + 单实例 + 串口桥）、多品牌 SWD 探针识别与 OpenOCD Tcl 批量读写、ELF/DWARF 符号偏移解析与 SHA256 缓存、工具链探测与 PATH 安全写入、GitHub 登录与 Git Graph 工作台、本地 HTTP + SSE + JSON-RPC 服务框架，以及暗黑工业风表盘/示波器/多语言/字号设置组件。
- **真正与“悬架哨兵”强耦合的部分**：仅集中在 [backend/calibrator.js](../backend/calibrator.js) 的专有标定算法（如 `TAU_ARM` 扫高、`LEG_TABLE` 提取、`runPitchGravitySweep`）、[backend/config_manager.js](../backend/config_manager.js) 的宏锚点读写（如 `robot_param.h`、`chassis_leg.c`）、[backend/elf_inspector.js](../backend/elf_inspector.js) 顶部写死的符号列表（`GIMBAL_EXPRS` / `CHASSIS_EXPRS`），以及 [frontend/index.html](../frontend/index.html) 中写死的四腿/云台 DOM 卡片。

因此，完全可以在**不重写底层通信、调试器驱动与桌面外壳**的前提下，抽离出一套轻量的 **Jellyfish Core 最小系统**，供战队内**步兵、英雄、工程、无人机、飞镖**等不同兵种通过一份声明式配置文件 + 可拼装 UI 组件快速定制专属上位机。

---

## 2. 现有代码资产盘点与解耦边界

以下为当前 `Host_Win`（`v0.4.11`）实测代码规模与复用属性盘点：

| 文件路径 | 规模（非空行 / KB） | 当前职责 | 复用归属 | 解耦难度 |
| :--- | :---: | :--- | :--- | :---: |
| `bin/launcher.cs` | 365 / 17.4 KB | Windows 单实例、后端托管、Edge `--app` 窗口启动与最大化 | **Core（通用壳）** | 低（后续补 `PerMonitorV2` 与多屏定位） |
| `bin/serial_bridge.cs` | 315 / 14.4 KB | 串口枚举、异步收发与 USB/PnP 设备桥接 | **Core（通用壳）** | 低 |
| `backend/openocd_client.js` | 823 / 34.1 KB | CMSIS-DAP / DAPLink / ST-Link / J-Link 识别、OpenOCD Tcl 6666 读写、Flash 烧录与残余进程清理 | **Core（完全通用）** | 极低 |
| `backend/toolchain_manager.js` | 714 / 27.3 KB | CMake / Ninja / ARM-GCC / GDB / OpenOCD 自动探测、文件夹扫描、安全写入用户/系统 PATH | **Core（完全通用）** | 极低 |
| `backend/github_manager.js` | 1169 / 51.6 KB | GitHub 登录、DPAPI 凭据存储、SCM 工作区管理、提交图谱与自更新检查 | **Core（可选通用模块）** | 低（将保护分支列表外置配置即可） |
| `backend/git_cred_helper.js` | 15 / 0.7 KB | Git 凭据辅助脚本 | **Core（可选通用模块）** | 极低 |
| `backend/server.js` | 617 / 25.7 KB | 零依赖 HTTP 静态托管、SSE 实时广播（33 Hz 遥测上限）与 JSON-RPC 路由 | **Core（路由表插件化）** | 低 |
| `backend/elf_inspector.js` | 411 / 16.6 KB | `arm-none-eabi-nm` + 批处理 `gdb` DWARF 偏移解析与 SHA256 缓存 | **Core + Profile 驱动** | 低（外置 `COMMON_EXPRS` / `BOARD_EXPRS` / `STRUCT_OFFSETS`） |
| `backend/dm_imu_protocol.js` | 96 / 3.2 KB | DM-IMU 串口协议解码 | **Plugin（传感器插件）** | 极低 |
| `backend/config_manager.js` | 815 / 32.3 KB | 围绕 `#if defined(ROBOT_CAR_<CAR>)` 的 C/H 源码回写、备份回滚与 `cube-cmake` 构建 | **半通用（需模板化锚点）** | 中 |
| `backend/calibrator.js` | 3219 / 139.1 KB | SWD 会话管理 + 遥测聚合 + `JFT1` 验签 + 云台扫角/底盘 `TAU_ARM`/SW 提取 | **需拆分为 `session_engine` + `sentry_plugin`** | 中高（核心拆分点） |
| `frontend/styles.css` | 652 / 35.2 KB | 暗黑主题令牌、BMW 风格表盘、电机卡片、弹窗、Toast、字号缩放 | **Core（通用主题与组件样式）** | 低 |
| `frontend/i18n.js` | 513 / 28.9 KB | 中英文双语词典框架 | **Core + Profile 扩展词条** | 低 |
| `frontend/index.html` | 779 / 53.4 KB | 顶栏、侧栏、仪表盘、零位标定、自动扫角、示波器、Git 工作台 DOM | **Shell + 兵种视图模板** | 中 |
| `frontend/app.js` | 4118 / 215.0 KB | 仪表盘动画、Canvas HiDPI 示波器、RPC/SSE 客户端、Git UI 及哨兵页面绑定 | **需拆分为 UI Runtime + 业务页面** | 中高 |
| `frontend/jellyfish.svg` | 45 / 3.3 KB | 品牌矢量图标 | **品牌资产** | 极低 |

> **关键观察**：`backend/` 除去 `calibrator.js` 中的哨兵专有标定拟合逻辑外，其余核心基础设施已经达到**零外部 npm 依赖、开箱可移植**的工程质量；真正阻碍跨兵种复用的只是“变量清单硬编码”和“前后端页面耦合”。

---

## 3. 目标架构设计（Jellyfish Core 最小系统）

```mermaid
flowchart TD
    subgraph Shell["桌面宿主层（全兵种零改动复用）"]
        L["bin/launcher.cs (PerMonitorV2 + Edge App)"]
        SB["bin/serial_bridge.cs (串口 / PnP 桥接)"]
    end

    subgraph Core["Jellyfish Core 最小系统内核"]
        SRV["HTTP + SSE + JSON-RPC 总线 (server.js)"]
        SWD["SWD 探针与 OpenOCD 引擎 (openocd_client.js)"]
        ELF["ELF / DWARF 解析与 SHA256 缓存 (elf_inspector.js)"]
        TC["工具链探测与 PATH 管理 (toolchain_manager.js)"]
        SESS["通用会话/遥测/验签引擎 (从 calibrator.js 拆分)"]
        GIT["可选 GitHub/Git 模块 (github_manager.js)"]
    end

    subgraph Profile["兵种声明层（按仓库替换）"]
        P["robot.profile.json (板型/符号/安全互锁/回写规则)"]
        EXT["专属标定插件 (如 sentry_calib_plugin.js)"]
    end

    subgraph UI["前端视图层（双模式 + 可 DIY 积木）"]
        LITE["青春版 / 精简监视视图 (仅电机 + 通信)"]
        FULL["完整版视图 (可折叠侧栏 + 聚焦进度浮层)"]
        COMP["标准组件库 (jf-gauge / jf-motor-grid / jf-scope / jf-tuner)"]
    end

    L --> SRV
    SB --> SRV
    SRV --> SWD
    SRV --> ELF
    SRV --> TC
    SRV --> SESS
    SRV --> GIT
    P --> ELF
    P --> SESS
    P --> COMP
    EXT --> SRV
    SRV --> LITE
    SRV --> FULL
    COMP --> FULL
    COMP --> LITE
```

---

## 4. 关键接口契约设计

### 4.1 声明式兵种配置文件（`robot.profile.json` 草案）

其他兵种只需在工程或上位机目录提供一份轻量的 JSON 声明，无需修改内核源码即可自动完成符号解析、电机监控、通信状态检查、RAM 调参和示波器绑定：

```json
{
  "schemaVersion": 1,
  "robotId": "HERO_SAMPLE",
  "displayName": { "zh": "英雄机器人", "en": "Hero Robot" },
  "boards": [
    {
      "id": "CHASSIS",
      "buildMacro": "HERO_CHASSIS_BOARD",
      "elfPath": "build/Debug/basic_framework.elf",
      "safeInterlock": { "expr": "chassis_cmd_recv.chassis_mode", "safeValues": [0] },
      "identityExpr": "g_fw_identity",
      "canBuses": ["hcan1", "hcan2"],
      "commChecks": [
        { "id": "dual_can", "type": "token_echo", "req": "g_chassis_comm_test_req", "ack": "g_chassis_comm_test_ack", "ok": "g_chassis_comm_test_ok", "online": "g_chassis_dual_online", "rxCnt": "g_chassis_comm_rx_cnt" }
      ],
      "motors": [
        { "label": "LF 轮", "expr": "wheel_lf", "structType": "DJIMotorInstance" },
        { "label": "RF 轮", "expr": "wheel_rf", "structType": "DJIMotorInstance" }
      ],
      "gauges": [
        { "label": "底盘功率", "expr": "chassis_power_w", "min": 0, "max": 120, "unit": "W", "redFrom": 95 }
      ],
      "tunerParams": [
        { "label": "航向环 Kp", "expr": "follow_pid.Kp", "min": 0, "max": 20, "step": 0.1, "writeback": { "file": "application/robot_param.h", "macro": "CHASSIS_FOLLOW_KP" } }
      ],
      "scopeChannels": ["chassis_power_w", "wheel_lf.measure.speed_aps"]
    }
  ],
  "defaultMode": "lite",
  "enabledModules": ["swd", "monitor", "scope", "tuner", "toolchain", "git"]
}
```

### 4.2 现有 RPC 接口（`backend/server.js`）归类矩阵

当前 `backend/server.js` 共暴露 **61 个 `case` RPC 接口**，天然可按核心 / 可选 / 专有分为三类：

| 类别 | 现有 RPC 接口 | 最小系统策略 |
| :--- | :--- | :--- |
| **Core 必选（15 个）** | `status.get`, `probes.list`, `openocd.killAll`, `toolchain.inspect`, `toolchain.browseFolder`, `toolchain.scan`, `toolchain.applyConfig`, `toolchain.addToPath`, `elf.inspect`, `connect`, `disconnect`, `ram.write`, `comm.dualTest`, `export.csv`, `system.shutdown` | 原样纳入 `Jellyfish Core`，直接驱动所有兵种 |
| **Core 可选通用（35 个）** | `config.*`（6：`save`, `read`, `dryRunPatch`, `applyPatch`, `backups.list`, `backups.rollback`）、`build.run`, `flash.run`、`serial.*`（4：`list`, `open`, `close`, `sendHex`）、`desktopTool.launch`、`host.*`（2：`checkUpdate`, `pullAndRestart`）、`github.*`（5：`status`, `loginToken`, `loginGcm`, `logout`, `openExternal`）、`git.*`（15：`overview`, `graph`, `commitDetail`, `diff`, `stage`, `unstage`, `discard`, `commit`, `fetch`, `pull`, `push`, `checkout`, `deleteBranch`, `stash`, `checkUpdate`） | 通过 `enabledModules` 按需开启（例如机械组发行包可仅启用监视 + 通信） |
| **兵种专属插件（11 个）** | `dm.calibCmd`, `comm.pcTest`, `dmImu.cmd`, `calib.pitchLimit.start`, `calib.pitchLimit.stop`, `calib.pitchGravity.start`, `calib.chassisImuFlat`, `calib.chassisLegZero`, `calib.chassisTauArm.start`, `calib.abort`, `calib.swLegExtract` | 迁移至 `plugins/<robotId>/`，通过插件注册表动态挂载到 `server.js` |

### 4.3 标准前端积木组件

最小系统提供 4 个复用现有暗黑工业视觉与 HiDPI Canvas 能力的通用渲染单元：

1. **电机状态网格组件**：根据 `motors` 声明和 DWARF 偏移表（`DJIMotorInstance` / `DMMotorInstance`），自动绘制在线状态、角速度/角度、力矩/电流、温度条、CAN ID 与守护计数。
2. **BMW 风格指针表盘组件**：输入量程、单位、红区阈值与符号名，即可自动渲染平滑阻尼指针与实时数值。
3. **RAM 热调参与源码回写组件**：基于 `tunerParams` 自动渲染滑块/输入框，并在点击写入源码前复用 Diff 预览与自动备份机制。
4. **高频 SWD 示波器组件**：基于 `scopeChannels` 自动构建通道选择标签并接入现有 HiDPI Canvas 绘图与 CSV 导出。

---

## 5. 多兵种复用适配矩阵

| 兵种 / 场景 | 直接复用（零代码修改） | 只需配置 `robot.profile.json` | 可选新增专属插件 |
| :--- | :--- | :--- | :--- |
| **步兵 / 全向轮** | SWD 连接、烧录、验签、示波器、Git、青春版监视 | 四轮 + 云台电机表、功率表盘、PID 热调参符号 | 功率模型拟合 / 小陀螺前馈整定 |
| **英雄（42mm）** | 同上 | 底盘 + 云台 + 双摩擦轮 + 拨弹盘电机表、发射速度/热量表盘 | 摩擦轮掉速补偿与 Pitch 弹道标定 |
| **工程 / 机械臂** | 同上 | 多轴关节电机结构体数组、气阀/微动开关位域、限位状态 | 多关节零点一键对齐与逆解示教 |
| **无人机 / 飞镖** | 同上 | 单板模式（无底盘板）、推杆/舵机/电调变量与通信心跳 | 弹道/拉距测试序列自动化 |
| **悬架哨兵（本项目）** | 同上 | 现行 `SENTRY` 双板符号与通道 | 现有 `TAU_ARM` 扫高、`LEG_TABLE` 提取与重力前馈拟合 |

---

## 6. 与“青春版 / 完整版”双模切换的天然协同

用户提出的**青春版（Lite）与完整版（Full）一键切换**需求，实际上正是最小系统最理想的默认形态：

- **青春版 = 最小系统原生自带的“通用健康监视器”**：只依赖 `SWD 连接 + 电机数组 + CAN/板间/外设通信状态`，完全不牵涉具体标定算法，天然适用于所有兵种的机械与硬件同学快速排障（看谁掉线、谁过温、CAN 错没报错、双板通不通）。
- **完整版 = 在最小系统之上叠加当前兵种的标定插件与研发工具**：增加 BMW 表盘、可折叠侧栏、居中聚焦任务进度 HUD、构建烧录、示波器与 Git 管理。
- 因此，未来抽离最小系统时，“青春版”几乎可以做到**零额外开发，开箱即用**。

---

## 7. 技术约束、风险与工程边界

| 风险 / 边界 | 原因说明 | 缓解策略 |
| :--- | :--- | :--- |
| **编译必须保留 DWARF 调试信息** | `elf_inspector.js` 依赖 `arm-none-eabi-gdb` 从 `.elf` 读取结构体成员偏移（`-g`）。若关闭调试符号或做极端剥离，无法自动解析字段偏移。 | 在最小系统文档与预检中强制提示开启 `-g`（如 `Debug` / `RelWithDebInfo`）；缺符号时给出清晰诊断而非静默失败。 |
| **SWD 实时轮询带宽有限** | OpenOCD Tcl（端口 6666）为半双工同步协议，一次批量读 20~30 个 float 约维持在 **35~50 Hz**。若某个兵种配置上百个高频通道，会导致帧率下降。 | 采用**“默认精简集合 + 仅对当前展开页/示波器勾选变量轮询”**策略，并将青春版与完整版的轮询字段集合分离。 |
| **结构体命名与字段差异** | 不同战队或老代码里的电机结构体可能并非 `DMMotorInstance` / `DJIMotorInstance`。 | 在 `robot.profile.json` 中支持声明 `structAdapters`（字段路径映射，如 `{ "angle": "measure.angle", "temp": "measure.temp" }`），无需改写 JS 代码。 |
| **安全互锁差异** | 写零、清错、热改力矩与标定动作必须校验安全模式（如本项目的 `ZERO_FORCE`），误操作有扫车风险。 | 将安全互锁抽为 `safeInterlock` 强制声明；未声明互锁表达式的写操作插件默认禁用或弹出二次确认。 |
| **Windows 桌面依赖** | 当前 `bin/launcher.cs`、`serial_bridge.cs` 与 PATH 写入逻辑面向 Windows（Edge WebView/App + PowerShell + .NET Framework 4.x `csc.exe`）。 | 短期保持 Windows 一流体验（补齐 `PerMonitorV2` 与多屏定位）；如需跨平台（Ubuntu 小电脑），可直接在浏览器访问 Node HTTP 服务，仅替换串口桥与探针枚举实现。 |

---

## 8. 分阶段落地路线图

| 阶段 | 目标 | 主要改动范围 | 预期成果 |
| :---: | :--- | :--- | :--- |
| **Phase 1：视图优化与双模落地** | 先完成当前仓库的体验升级 | 替换微笑水母图标、可折叠侧栏、任务聚焦模糊 HUD、多屏 `PerMonitorV2` 自适应、**青春版 / 完整版一键切换** | 立刻解决机械组“界面太复杂”和跨显示器排版问题 |
| **Phase 2：内核与配置解耦** | 剥离硬编码符号清单与引擎 | 从 `calibrator.js` 拆出通用 `session_engine.js`；将 `elf_inspector.js` 的符号列表改为读取 `profiles/sentry.profile.json` | 最小系统雏形跑通，悬架哨兵成为“第一个接入的 Profile” |
| **Phase 3：最小系统模板化** | 形成独立可复用脚手架 | 新建最小模板仓库（如 `Jellyfish_Core`）+ `robot.profile.json` Schema 校验 + 接入第 2 个兵种验证（如步兵或英雄） | 战队同学只需改配置或配合 AI 扫描自身固件代码，即可在数十分钟内生成专属调参上位机 |

---

## 9. 结论与建议

将 `Jellyfish_Tuner` 演进为“**通用最小系统内核 + 声明式兵种 Profile + 青春版/完整版双模 UI**”在技术上完全可行、成本可控且无明显架构死角。建议按 **先落地 Phase 1（双模与 UI/多屏优化） → 再按 Phase 2 渐进拆出 `session_engine` 与 `profile.json`** 的节奏推进，既不影响现阶段悬架哨兵的实车联调进度，也能让后续各兵种直接坐享成熟的 SWD、ELF 验签、工具链检测与桌面化基础设施。

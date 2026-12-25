# JellyCore

> **分支**：[`CwaysY/Jellyfish_Tuner` · `JellyCore`](https://github.com/CwaysY/Jellyfish_Tuner/tree/JellyCore)  
> **当前版本**：`v0.1.1`（独立版本号序列，不沿用 `Jellyfish Tuner` 的 `0.7.x`）  
> **定位**：面向全兵种（步兵 / 英雄 / 工程 / 无人机 / 飞镖 / 哨兵）的**可移植青春版 SWD 实时监视器**。

只需要关注 **电机状态、外置 IMU 和通信检测**——**完全不懂前端、不懂 JavaScript 也能使用**。打开内置的「兵种配置向导」，选中你工程编译出的 `*.elf`，勾选真实电机与设备即可开始监视。

> 与 `Host_Win` 分支（`Jellyfish Tuner`）的关系：
> - **`JellyCore` 分支（本分支）**：精简可移植的**青春版最小系统** + 零代码 ELF 自动扫描与兵种配置向导，追求低 Bug 率与跨兵种通用性。
> - **`Host_Win` 分支**：面向悬架哨兵的完整版调参上位机（含仪表盘、自动标定、示波器、Git 工作台与 `Setup.exe` Releases）。

---

## 一、核心特性

- **零 JS / 零手写 JSON 配置向导**：选择任意 STM32 `*.elf`（编译需带 `-g`），自动通过 `arm-none-eabi-nm` / `arm-none-eabi-gdb` 扫描出真实电机（区分 `DM` 达妙 / `DJI` 大疆 / `Custom`，支持指针与直接结构体、自动展开数组，并自动排除驱动池数组）、外置 IMU（`imu_t` / `INS_t`）、CAN 总线句柄与通信检测变量组，勾选保存即可使用。
- **中文一键体检**：自动校验每个勾选项是否在当前 `.elf` 中真实存在、结构体偏移是否完整，填错直接中文提示。
- **纯 Profile 驱动**：主界面完全按 `profiles/*.profile.json` 动态渲染（无硬编码电机名），支持多兵种 Profile 一键下拉切换（已内置 `sentry_chassis`、`sentry_gimbal` 与通用模板 `custom_robot_template`）。
- **多芯片预设**：配置向导内置 `STM32F4` / `STM32H7` / `STM32G4` / `STM32F1` 目标配置（`targetCfg`）及可选 `canEsr` 硬件错误计数监测。
- **免装环境 & 友好体验**：复用内置 Node.js 与 OpenOCD、WebView2 无边框一体化顶栏、微笑水母图标、海底水母 SWD 连接特效、防穿模自适应布局、中英文与字体大小切换（`12–28px`）。
- **保留完整版后端 API**：`backend/` 中的标定、源码宏回写、编译烧录、串口 DM-IMU、GitHub/Git 模块均原样保留并按需懒加载，方便后续有需要的同学自行开发完整版界面或专属插件（详见 [docs/FULL_MODE_API.md](docs/FULL_MODE_API.md)）。

---

## 二、快速开始（无需懂前端 / JS）

### 1. 获取 `JellyCore` 分支

```powershell
git clone -b JellyCore --single-branch https://github.com/CwaysY/Jellyfish_Tuner.git D:\JellyCore
```

双击根目录 [`Start_JellyfishTuner.bat`](Start_JellyfishTuner.bat) 即可启动（自动识别本机 WebView2 Runtime 打开无边框桌面窗口；缺失时回退 Edge `--app=` 模式）。

### 2. 适配你自己的兵种（3 步）

1. **点击右上角「兵种配置向导」**：填写配置 ID（英文/数字）、显示名称与芯片平台。
2. **浏览并扫描 `*.elf`**：点击「浏览 *.elf」选择 `build/Debug/*.elf`，再点击「扫描实际电机与设备」。勾选本车要看的电机、外置 IMU 和通信链路，可直接修改中文名称与分组名。
   - 若结构体成员名与默认 `DMMotorInstance` / `DJIMotorInstance` / `imu_t` 不同，展开底部「高级：自定义结构体字段映射」填写映射即可。
3. **点击「一键体检」→「保存并启用」**：插上 CMSIS-DAP / ST-Link / J-Link 探针，点击「连接 SWD」开始监视。

> 详细的 C 固件最小约定（`-g`、可选 `g_fw_identity`、可选通信测试变量）见 [docs/JELLYCORE_GUIDE.md](docs/JELLYCORE_GUIDE.md)。

---

## 三、工具链说明

| 场景 | 需要的工具 |
| :--- | :--- |
| 只连接已带缓存的示例 ELF（`sentry_chassis` / `sentry_gimbal`） | **仅需内置 OpenOCD**（位于 `bin\tools\openocd\`，免配置） |
| 扫描其他兵种自定义 `*.elf` | 需要本机有 `arm-none-eabi-gdb.exe` 与 `arm-none-eabi-nm.exe`；点击顶部「工具链」选文件夹即可自动识别并写入 PATH |

---

## 四、目录结构

| 路径 | 说明 |
| :--- | :--- |
| `VERSION` | `JellyCore` 独立版本号（当前 `0.1.1`） |
| `backend/core_engine.js` | Profile 驱动的青春版 SWD 监视内核（电机 / IMU / CAN ESR / 通信测试） |
| `backend/profile_scanner.js` | ELF/DWARF 自动扫描、驱动池过滤、结构体字段映射与中文体检器 |
| `backend/server.js` | HTTP + SSE + JSON-RPC 服务（默认走 `core_engine`，完整版 API 懒加载保留） |
| `profiles/` | 兵种 Profile 目录（内置 `sentry_chassis`、`sentry_gimbal`、`template.generic`） |
| `frontend/` | 轻量青春版界面与零代码兵种配置向导 |
| `docs/JELLYCORE_GUIDE.md` | 面向纯电控/机械同学的接入说明（不涉及任何前端/JS） |
| `docs/FULL_MODE_API.md` | 保留的完整版后端模块与 RPC 接口清单 |
| `test_all.js` | 离线回归测试（语法、真实 ELF 自动扫描、快照构建与服务冒烟） |

---

## 五、离线自检与运行测试

```powershell
node test_all.js
```

验证内容包括：前后端 JS 语法检查、真实底盘/云台 ELF 自动扫描与误判过滤、无 ARM 工具链时的缓存回退校验、`DM`/`DJI`/`Generic` 电机与 IMU 帧率快照构建、以及 `JellyCore` 与保留完整版 API 的 HTTP/RPC 冒烟测试。

---

## 六、开发建议

每次上传源代码时同步上传最新固件，以供后续更新使用。

## License

本项目采用 [MIT License](LICENSE) 开源（固件相关第三方组件按其各自许可证执行）。

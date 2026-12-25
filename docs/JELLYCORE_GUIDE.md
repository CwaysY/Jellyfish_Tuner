# JellyCore（青春版可移植最小系统）使用说明

> **面向人群**：完全不懂前端、不懂 JavaScript 的电控 / 机械 / 硬件同学。  
> **核心理念**：一个上位机通用于**步兵 / 英雄 / 工程 / 无人机 / 飞镖 / 哨兵**——只需要用向导选中你车上的 `*.elf`，勾选实际电机、外置 IMU 和通信链路，就能实时监视。**无需改任何前端或 JS 代码。**

---

## 一、快速上手（3 步，约 2 分钟）

1. **打开上位机**（`JellyfishTuner.exe`，或将本分支与内置 `OpenOCD` 一起运行）。
   - 右上角下拉框已内置哨兵双板示例配置：`sentry_chassis`、`sentry_gimbal`。
2. **点击右上角「⚙ 兵种配置向导」**：
   - 填写 **配置 ID**（如 `infantry_chassis`）与 **显示名称**（如 `步兵底盘`），选择 **芯片平台**（`STM32F4` / `STM32H7` / `STM32G4` / `STM32F1`）。
   - 点击 **「浏览 *.elf」** 选中你工程编译出的 `build/Debug/xxx.elf`。
   - 点击 **「扫描实际电机与设备」**，上位机会自动调用 `arm-none-eabi-nm` / `arm-none-eabi-gdb` 列出固件里真实存在的：
     - 电机变量（自动区分 `DM` 达妙 / `DJI` 大疆 / `Custom`，自动展开数组如 `wheel[0..3]`，并自动取消勾选驱动池数组 `dji_motor_instance[...]`）；
     - 外置 IMU / 姿态传感器（`imu_t`、`INS_t` 等）；
     - 通信检测变量组（自动配对 `g_*_comm_test_req / ack / ok / online / rx_cnt`）；
     - CAN 总线句柄（`hcan1` / `hcan2` / `hfdcan1` 等）。
   - 勾选你要看的电机、IMU 与通信链路，可直接改中文显示名和分组名（如 `底盘行走`、`云台`、`发射机构`）。
3. **点击「一键体检」→「保存并启用」**：
   - 体检会自动核对每个勾选项是否真的存在于当前 `.elf` 中、结构体成员偏移是否完整；若有问题会直接给出中文提示。
   - 保存后生成 `profiles/<id>.profile.json`，主界面立即按你的配置渲染，插上调试探针点击「连接 SWD」即可监视。

---

## 二、其他兵种 C 固件最小约定（纯 C，不强制）

| 能力 | 固件侧需要做什么 | 不加会怎样？ |
| :--- | :--- | :--- |
| **读取电机 / IMU（必需）** | 编译时保留调试符号 **`-g`**（CMake `Debug` 或 `RelWithDebInfo`） | 没有 `-g` 就无法从 `.elf` 自动查结构体成员偏移 |
| **标准电机结构体（推荐）** | 沿用 `DJIMotorInstance` / `DMMotorInstance`（指针或直接结构体变量均可，数组也可） | 若字段名不同，只需在向导「高级：自定义结构体字段映射」填映射即可 |
| **固件签名防烧错（可选）** | 保留 `g_fw_identity`（`JFT1` 结构体） | 不加也完全可用，上位机会自动跳过验签并进入只读监视 |
| **双板 / 外设通信一键测试（可选）** | 定义 `g_<名称>_comm_test_req` / `ack` / `ok` / `dual_online`（或 `comm_online`） / `comm_rx_cnt` | 不加时通信区仍会正常显示 SWD 与 CAN 总线错误计数器 |

### 自定义结构体字段映射示例（仅在非标准命名时需要）

如果你们车队的电机结构体成员名不是默认的 `measure.speed` / `measure.temperature`，在向导底部的「高级：自定义结构体字段映射」粘贴类似下面的映射即可：

```json
{
  "dji": {
    "speed": "measure.spd_rpm",
    "realCurrent": "measure.current_ma",
    "temp": "measure.temp_c"
  }
}
```

---

## 三、工具链需求说明

- **只连接已带缓存的示例 ELF**：只需内置 `OpenOCD`，机械/硬件同学无需装 ARM GCC。
- **扫描其他兵种自定义 `.elf`**：需要本机能找到 `arm-none-eabi-gdb.exe` 与 `arm-none-eabi-nm.exe`；缺失时点击右上角「🛠 工具链」，选择工具链文件夹即可自动识别并写入 PATH。

---

## 四、关于完整版 API 与切换分支

- 本分支 **`JellyCore`** 专注保证**青春版的可移植性与低 Bug 率**。
- 原有完整版后端模块（自动标定、源码宏回写、编译烧录、串口 DM-IMU 工具、GitHub/Git 工作台）的 API **已全部保留**，接口说明见 [FULL_MODE_API.md](./FULL_MODE_API.md)。
- 悬架哨兵正在使用的完整版界面始终保留在 **`Host_Win`** 分支，互不影响（`git checkout Host_Win` 随时切回）。

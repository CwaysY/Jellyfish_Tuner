# Jellyfish Tuner (`D:\Jellyfish_Tuner`)

> **开源仓库**：水母上位机已独立开源至 GitHub：<https://github.com/CwaysY/Jellyfish_Tuner>（`Host_Win` 分支）。欢迎机械、硬件和电控同学下载使用。

面向 `suspension_infantry`（哨兵 `SENTRY` / 1步兵 `FIRST` / 8步兵 `EIGHTH`）的桌面调参与标定上位机，双击根目录 [`JellyfishTuner.exe`](file:///D:/Jellyfish_Tuner/JellyfishTuner.exe) 启动。

> **编译与烧录**：`切换宏 + 编译并烧录` 会先切换 `robot_param.h` 板型宏，再自动调用 VS Code STM32Cube 扩展的 `cube-cmake --build build/Debug --`（与 VS Code 内编译同一套命令/产物）编译 `build/Debug/basic_framework.elf.elf`，随后烧录并验签；`烧录 build/Debug 当前 ELF` 则只读取现有 ELF，不编译、不改源码。

## 目录结构
- [`JellyfishTuner.exe`](file:///D:/Jellyfish_Tuner/JellyfishTuner.exe): 独立桌面窗口启动器（自动拉起 Node 后端与独立 WebView 窗口，关闭窗口自动回收所有子进程）。
- [`data/config.json`](file:///D:/Jellyfish_Tuner/data/config.json): 工程、工具链（OpenOCD / ARM-GCC / CMake）、CAD 图纸目录及官方桌面助手路径配置。
- [`backend/elf_inspector.js`](file:///D:/Jellyfish_Tuner/backend/elf_inspector.js): DWARF 符号表/结构体偏移/字节类型解析及 `JFT1` 固件身份提取（按 ELF SHA256 缓存）。
- [`backend/openocd_client.js`](file:///D:/Jellyfish_Tuner/backend/openocd_client.js): DAP-Link / ST-Link / J-Link 扫描、残留 OpenOCD 清理、Tcl 6666 无停机合并读写与一键烧录。
- [`backend/calibrator.js`](file:///D:/Jellyfish_Tuner/backend/calibrator.js): 全局急停（`Space`）、C 板代理 DM CAN `0xFE/0xFB`、Pitch 限位记录、Pitch 重力双向消迟滞拟合、四腿零点 & `TAU_ARM` 双向辨识、`leg_table_sw.ps1` 提取。
- [`backend/config_manager.js`](file:///D:/Jellyfish_Tuner/backend/config_manager.js): 限定 `#if defined(ROBOT_CAR_<CAR>)` 区块的安全写码器与自动备份/回滚系统（`D:\Jellyfish_Tuner\backups`）。
- [`bin/serial_bridge.exe`](file:///D:/Jellyfish_Tuner/bin/serial_bridge.exe) + [`backend/dm_imu_protocol.js`](file:///D:/Jellyfish_Tuner/backend/dm_imu_protocol.js): DM-IMU-L1 USB CDC 直连与一键 CAN 1Mbps/陀螺零偏校准。
- [`backend/github_manager.js`](file:///D:/Jellyfish_Tuner/backend/github_manager.js) + [`scripts/update_and_restart.ps1`](file:///D:/Jellyfish_Tuner/scripts/update_and_restart.ps1): GitHub 登录鉴权、VS Code 源码管理、GitLens 提交图，以及与固件代码完全解耦的 `Host_Win` 分支自更新（仓库：`CwaysY/Jellyfish_Tuner`）。

## 新电脑部署 / 下拉更新 (`Host_Win` 解耦分支)
- **仅克隆上位机分支**:
  ```powershell
  git clone -b Host_Win --single-branch https://github.com/CwaysY/Jellyfish_Tuner.git D:\Jellyfish_Tuner
  ```
- 双击 [`Start_JellyfishTuner.bat`](file:///D:/Jellyfish_Tuner/Start_JellyfishTuner.bat) 即可自动初始化 `data/config.json` 并用本机 `.NET 4.x csc.exe` 编译 `JellyfishTuner.exe` 与 `bin/serial_bridge.exe` 后启动。
- 已安装环境下，可在上位机【GitHub / 源码管理】页点击 **【⬇ 下拉 Host_Win 并自动重启上位机】**，后台将自动从 GitHub 主仓库 `git pull` 并在必要时重编 `.exe` 后重启上位机。

## License
本项目采用 [MIT License](https://github.com/CwaysY/Jellyfish_Tuner/blob/Host_Win/LICENSE) 开源。

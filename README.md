# Jellyfish Tuner

> **开源仓库**：[`CwaysY/Jellyfish_Tuner`](https://github.com/CwaysY/Jellyfish_Tuner)（`Host_Win` 分支）  
> **正式发行版下载（推荐）**：**[前往 GitHub Releases 下载最新版 Setup.exe](https://github.com/CwaysY/Jellyfish_Tuner/releases/latest)**（全部版本：[`/releases`](https://github.com/CwaysY/Jellyfish_Tuner/releases)）

面向 `suspension_infantry`（哨兵 `SENTRY` / 1步兵 `FIRST` / 8步兵 `EIGHTH`）的桌面 SWD 实时观测、调参、标定与固件烧录上位机。

### 快捷安装方式（推荐下载 `Setup.exe`）

1. 打开 **[GitHub Releases 最新版](https://github.com/CwaysY/Jellyfish_Tuner/releases/latest)**，仅需下载 **`JellyfishTuner-Setup.exe`**（不到 100 KB）。
2. 双击运行安装向导，选择：
   - 安装目录（默认 `%LocalAppData%\JellyfishTuner`）；
   - **默认启动版本**：`完整版 (Full)` 或 `青春版 (Lite)`（运行时顶栏可随时临时切换，全局设置中可修改默认项）；
   - **界面语言**：默认 `简体中文`（可选 `English`）；
   - **GitHub 登录**：默认跳过（推荐机械 / 硬件同学）。
3. 点击 **「立即安装」**，向导会自动从 Release 下载对应运行包、解压安装（升级时自动保留已有 `data\config.json` 与登录态）并创建桌面快捷方式。
4. **赛场离线安装**：若现场无外网，可在同一个 Release 页面同时下载 `JellyfishTuner-v*-win64.zip` 放在 `JellyfishTuner-Setup.exe` 同目录下双击安装，即可 100% 离线完成。

## 一、给机械 / 硬件同学：只观测（无需固件源码，无需安装工具链）

上位机目录已经内置了只观测所需的全部文件：

- **便携版 Node.js**：`bin\node\node.exe`（无需另外安装 Node.js）；
- **OpenOCD**：`bin\tools\openocd\bin\openocd.exe`（含 `openocd\scripts`，自动识别为“内置组件”，无需配置 PATH）；
- **云台 / 底盘板 ELF 及预解析缓存**：
  - `data\firmware\gimbal\basic_framework.elf`
  - `data\firmware\chassis\basic_framework.elf`
  - `data\elf_cache\<ELF SHA256 前16位>.json`（已由开发机提前解析好符号地址与结构体偏移，观测端不需要 `arm-none-eabi-gdb / nm`）。

### 1. 下载与启动

1. 打开 GitHub 仓库页面：<https://github.com/CwaysY/Jellyfish_Tuner>，点击 **Code → Download ZIP** 下载最新压缩包并完整解压；或者：
   ```powershell
   git clone -b Host_Win --single-branch https://github.com/CwaysY/Jellyfish_Tuner.git D:\Jellyfish_Tuner
   ```
2. 双击根目录的 [`Start_JellyfishTuner.bat`](Start_JellyfishTuner.bat)。首次启动会自动使用 Windows 自带的 .NET Framework 4.x `csc.exe` 编译 `JellyfishTuner.exe` 与 `bin\serial_bridge.exe`，然后打开上位机窗口；之后每次启动也会自动重新编译这两个 exe，保证与源码一致。
3. **运行环境说明**：Windows 10/11 一般已内置 **Microsoft Edge WebView2 Runtime**，启动器会直接打开真·无边框一体化桌面窗口（若个别精简系统缺少 WebView2 Runtime，会自动回退到 Edge `--app=` 模式）。除系统组件外，不需要安装 Node.js、CMake、Ninja、ARM-GCC 或 OpenOCD（它们已内置或自带）；首次通过源码启动本地编译 exe 需要 .NET Framework 4.x（仓库另带 `bin\prebuilt` 预编译兜底）。
4. 首次启动会自动生成 `data\config.json`（来自 `config.example.json`）。其中 `workspaceDir` / `elfPath` 等路径是开发机的固件工程路径；**只观测时可以忽略**，上位机会自动回退到 `data\firmware` 里内置的对应板型 ELF。

### 2. 只观测的操作步骤

1. 插上 CMSIS-DAP / DAP-Link 调试器（USB）。
2. 打开上位机，在顶部选择**目标板**：`云台板 GIMBAL` 或 `底盘板 CHASSIS`（必须与当前连接的板子一致），探针下拉框保持默认即可（只有 1 个探针时自动选中）。
3. 点击 **连接 SWD**。
   - 如果弹出“工具链缺失警告”（例如缺少 `arm-none-eabi-gdb / nm` 或 VS Code 扩展）：**忽略即可**，只观测不需要它们，程序会继续连接；
   - 如果提示找不到 ELF：确认顶部选择的板型与仓库中 `data\firmware` 下的 ELF 对应，并确认下载的是最新 `Host_Win` 分支。
4. 连接成功后即可在仪表盘、曲线、电机状态、参数页面实时查看数据（急停/失能请使用遥控器左拨杆打下或直接断电）。
5. 若提示探针未检测到：点击探针选择框旁的刷新按钮；CMSIS-DAP v2 调试器在部分新电脑上需要先用 Zadig 安装一次 **WinUSB** 驱动（CMSIS-DAP v1 HID 模式免驱）。
6. 探针识别不写死 VID/PID：会读取 Windows 上报的产品名和接口类型（如 `ATK-HS-V3-CMSIS-DAP`、`CMSIS-DAP`、`DAPLink`、`ST-Link`、`J-Link`、`WCH-Link` 及 WinUSB/HID 调试接口），不同品牌的调试器应能自动出现在探针列表中；未知品牌按 CMSIS-DAP 处理。

> 观测只需要“调试器 + OpenOCD + 与板内固件匹配的 ELF/解析缓存”，不需要 `workspaceDir` 固件源码，也不需要编译工具链。

## 二、工具链检测与目录扫描

工具链检测支持以下工具：

| 工具 | 用途 | 说明 |
|---|---|---|
| `openocd.exe` | 观测 / 烧录 | **已内置**于 `bin\tools\openocd\bin\openocd.exe`，自动优先识别（显示“内置组件”） |
| `arm-none-eabi-gdb.exe` / `arm-none-eabi-nm.exe` | 解析新 ELF 的 DWARF 符号与偏移 | 内置两板 ELF 已有预解析缓存；只有新编译/未缓存的 ELF 才需要 |
| VS Code STM32Cube 扩展（`cube-cmake.exe` + `cube.exe`） | 编译固件 | 自动检测本机 `~/.vscode/extensions` 下的 STM32Cube 扩展，优先使用与 VS Code 相同的 `cube-cmake --build build/Debug --` |
| `cmake.exe` / `ninja.exe` / `arm-none-eabi-gcc.exe` / `arm-none-eabi-readelf.exe` | 编译回退 / 可选工具 | 仅作为无 VS Code 扩展时的回退检测 |

### 检测顺序与扫描说明

- 优先级：**本次手动扫描目录** > **上位机内置组件** > `data/config.json` 配置 > 系统 PATH。
- 在【工具链检查】中点击 **📂 选择文件夹扫描** 会弹出独立的 Windows“浏览文件夹”资源管理器对话框（置顶显示，不会藏到 Edge 窗口后面），**默认打开上位机根目录**（即 `Jellyfish_Tuner` 所在目录）；也可以直接点击“扫描路径”扫描输入框中的目录（默认同样是上位机根目录）。
- 扫描会递归查找子目录中的上述 exe，跳过符号链接和系统大目录；带 10 秒超时保护，超时会提示并停止，不会卡死。
- **缺失工具链只警告、不阻止操作**：连接 SWD 只真正依赖 OpenOCD（已内置）；编译/烧录相关工具缺失时会给出黄色警告并继续尝试。
- “一键配置环境变量”只用于把**外部**工具目录写入 Windows PATH；如果只识别到内置 OpenOCD，它会保持禁用并提示“内置组件无需 PATH”，这不是故障。需要编译时请安装 VS Code STM32Cube 扩展和 ARM 工具链，或扫描包含这些工具的目录，然后再配置。

## 三、固件更新后如何刷新 ELF 缓存

- 每次通过上位机**成功烧录**（`烧录 build/Debug 当前 ELF` 或 `切换宏 + 编译并烧录`）后，会自动把本次烧录的 ELF 复制到：
  - 云台板：`data\firmware\gimbal\basic_framework.elf`
  - 底盘板：`data\firmware\chassis\basic_framework.elf`
  - 并更新 `data\firmware\manifest.json`（记录板型、SHA256、固件编译时间、保存时间等）；
  - 同时 `data\elf_cache\<sha前16位>.json` 会保存该 ELF 的预解析结果。
- 当前仓库内置的两份 ELF：**CHASSIS**（2026-12-27 02:24:09 构建）和 **GIMBAL**（2026-12-27 01:53:36 构建），均由最新固件源码编译（含 `DM-IMU-L1` 全 `0x7FFF` 10 ms 硬拦截与 `0x00` 限频自动热重启自愈），并已生成对应预解析缓存。
- 如果固件代码改了，请在开发机用上位机重新烧录一次对应板型，然后把更新后的 `data\firmware` 与 `data\elf_cache` 提交到 `Host_Win` 分支；其他同学下拉更新或重新下载压缩包即可观测新固件。
- `data\firmware` 与 `data\elf_cache` 纳入 Git 跟踪；`data\config.json`、`data\_ready.json`、`data\edge_profile` 等仍为本机忽略文件。

## 四、给电控 / 固件开发：编译与烧录

1. 编译工具链：安装 VS Code 并安装 **STM32CubeIDE for Visual Studio Code** 扩展（提供 `cube-cmake` / `cube.exe`），或在本机配置 `cmake.exe` 回退；同时在 `data\config.json` 的 `workspaceDir` 指向固件仓库路径（默认示例为 `D:\Common_Project\suspension_infantry`）。
2. 上位机按钮：
   - **连接 SWD / 断开**；
   - **切换宏 + 编译并烧录当前板**：先修改 `application\robot_param.h` 中的 `SENTRY_GIMBAL_BOARD` / `SENTRY_CHASSIS_BOARD` 宏，再自动调用 VS Code STM32Cube 的 `cube-cmake --build build/Debug --` 编译 `build\Debug\basic_framework.elf`，随后烧录并验签；
   - **切换宏并仅编译 Debug ELF**：只编译不烧录；
   - **烧录 build/Debug 当前 ELF**：只读取现有 ELF 烧录，不编译、不改源码。
3. 编译产生的新 ELF 需要 `arm-none-eabi-gdb.exe` / `arm-none-eabi-nm.exe` 来解析符号和结构体偏移；若未检测到会在工具链检查中给出警告，可指定包含 ARM 工具链的目录。
4. 使用前建议先确认固件仓库所在的 VS Code 能正常编译一次（已生成 `build\Debug` 或 CMake preset `Debug` 可用）。

## 五、GitHub 自助更新与目录结构

- 仓库：<https://github.com/CwaysY/Jellyfish_Tuner>，分支 `Host_Win`。
- 首次部署可用：
  ```powershell
  git clone -b Host_Win --single-branch https://github.com/CwaysY/Jellyfish_Tuner.git D:\Jellyfish_Tuner
  ```
- 已安装环境下，可在上位机【GitHub / 源码管理】页登录 GitHub 后点击 **⬇ 下拉 Host_Win 并自动重启上位机**：后台会自动 `git pull`，清理旧启动器/旧 Edge 窗口，必要时重编 `JellyfishTuner.exe` 与 `bin\serial_bridge.exe`，然后重新启动；过程记录在 `logs\update.log`。更新前若上位机目录有未提交修改，可勾选“更新前自动 Stash”。
- **在线检查/下拉更新仅适用于 `git clone` 部署的目录（目录内必须有 `.git`）**。通过 GitHub 页面 **Code → Download ZIP** 解压得到的目录不是 Git 仓库，点击检查/下拉更新会提示“当前上位机目录是 ZIP 解压版本（没有 .git 目录）”；ZIP 用户请直接重新下载最新 ZIP 覆盖替换（保留 `data\config.json`、`data\edge_profile` 等本机文件），或改用上面的 `git clone` 方式重新部署。
- 上位机当前版本号显示在左下角 **“上位机版本”**（格式如 `v0.4.11`）；如果当前目录可用 Git 检查更新，版本号后会追加“最新”或“有更新 ↓N”。
- 主要文件：
  - `JellyfishTuner.exe`：窗口启动器（本地由 `bin\launcher.cs` 编译）；
  - `bin\node\node.exe`：内置便携版 Node.js 运行时；
  - `bin\tools\openocd\`：内置 OpenOCD（观测/烧录用）；
  - `backend\`：Node 后端（ELF 解析缓存、OpenOCD Tcl 通信、调参写回、GitHub 管理）；
  - `frontend\`：界面；
  - `data\firmware\`、`data\elf_cache\`：内置两板 ELF 与预解析缓存；
  - `scripts\build_exe.ps1`、`scripts\update_and_restart.ps1`：编译 exe 与更新重启脚本。

## 六、常见问题

- **启动提示找不到 `node.exe`**：旧版问题，v0.3.3 起已内置 Node.js，重新下载最新压缩包即可。
- **首次启动提示 `JellyfishTuner.exe` / `serial_bridge.exe` 缺失**：请确认已把 ZIP **完整解压**到可写目录，不要直接在压缩包预览里运行；启动脚本会显示编译输出并写入 `logs\build.log`。v0.4.1 起如果本机 .NET 编译失败，会自动用仓库自带的 `bin\prebuilt\` 预编译文件兜底。若仍失败，请把 `logs\build.log` 发给开发者。
- **选文件夹的弹窗找不到**：旧版弹窗可能被挂到 Edge 窗口后面；v0.3.5 已改为独立的“浏览文件夹”资源管理器弹窗并置顶，默认上位机目录。
- **为什么任务管理器里有 Edge / 怎么不是普通浏览器标签页**：界面是网页前端，启动器使用 Windows 自带的 Edge 以 `--app=` 模式渲染成独立桌面窗口（没有标签栏和地址栏，使用独立的 `data\edge_profile` 配置目录）。v0.4.1 起启动参数已加入 `--disable-sync` 等隔离选项，避免出现 Edge 同步/登录提示。
- **选择目录扫描不到工具**：确认目录中存在上表中的 exe 文件；`backend` 目录只有 JS 后端源码，本来就没有工具链文件。内置 OpenOCD 会直接显示为“内置组件”，不需要扫描。
- **没有工具链还能连接 SWD 吗**：只观测时可以。OpenOCD 和两板 ELF 缓存已经内置，缺少编译工具链不影响连接；要编译固件才需要 VS Code STM32Cube 扩展和 ARM 解析工具。
- **断开 SWD 后 OpenOCD 还会留在后台吗**：不会。点击断开或自动断线时，后台会结束本程序启动的 `openocd.exe`（必要时强制结束），释放调试器；它不会主动结束 EmberProbe / Ozone 等其他工具启动的 OpenOCD。如果检测到其他 OpenOCD 进程，连接时会提示，可使用“清理残留 OpenOCD”手动清理。
- **检查更新提示“尚未初始化”是什么意思**：说明当前上位机目录不是 Git 仓库（通常是 ZIP 解压的）；在线更新按钮无法使用，请重新下载最新 ZIP 或改用 `git clone` 部署，具体见第五节。
- **调参写回源码**：页面中的参数修改会写入固件源码并自动备份（`backups\`），需要重新编译并烧录后才在板子上生效。

## 七、协作与权限：只允许通过 PR 合并（保护 Host_Win）

仓库已包含 [`.github/CODEOWNERS`](.github/CODEOWNERS)，将所有文件的所有者设为 `@CwaysY`。要真正做到“其他人不能直接 push，必须经仓库所有者同意”，还需要在 GitHub 网页上设置一次分支保护（仓库文件无法代办这一步）：

1. 以仓库所有者身份打开 GitHub 仓库 → **Settings → Rules → Rulesets → New branch ruleset**；
2. **Rule name** 填例如 `protect-host-win`，**Enforcement status** 选择 **Active**；
3. **Target branches** 点击 Add target → Include by pattern → 填写 `Host_Win`（或添加默认分支）；
4. **Rules** 建议勾选：
   - **Restrict deletions**（禁止删除分支）、**Block force pushes**（禁止强推）；
   - **Require a pull request before merging**，**Required approvals** = `1`；
   - 勾选 **Dismiss stale pull request approvals when new commits are pushed**、**Require review from Code Owners**（必须由 `@CwaysY` 审核）、**Require conversation resolution before merging**；
   - **Restrict updates**、**Require linear history**、Automated verification、Security & Quality、Require signed commits 均可不勾选；
5. **Bypass list**：点击 Add bypass → Roles → 添加 **Repository admin**（或 Users → `CwaysY`）。这一步很重要：这样只有仓库管理员/你自己可以继续直接推送或合并；其他人不能直接 push `Host_Win`，也无法绕过审核。如果你把 Bypass list 留空，那么连你自己也必须通过 PR 且需要别人审批，无法自己推送；
6. 点击 **Create** 保存；注意不要给其他 Write 协作者加入 Bypass list。

协作者权限建议：

- **最省事、最安全**：不把别人加为 collaborator。仓库是公开的，其他同学可以 **Fork** 仓库 → 在自己的分支修改 → 向 `CwaysY/Jellyfish_Tuner` 的 `Host_Win` 分支提交 Pull Request，只有你本人能审核并合并；
- 如果确实需要让某些同学直接向上游仓库推送分支，再把他们加为 **Write** 权限（不要给 Admin）。保护生效后他们只能推送自己的分支并开 PR，不能直接 push `Host_Win`；
- 协作者提交流程：
  ```powershell
  git clone -b Host_Win --single-branch https://github.com/CwaysY/Jellyfish_Tuner.git
  cd Jellyfish_Tuner
  git checkout -b fix/your-change
  git add .
  git commit -m "vX.Y.Z 说明改动"
  git push origin fix/your-change
  ```
  然后在 GitHub 创建 Pull Request 到 `Host_Win`，等待 `@CwaysY` 审核合并。

> 注意：ZIP 下载的用户本来就没有仓库写权限；他们如需贡献只能通过 Fork + PR。规则开启后，不在 Bypass list 中的其他用户都无法直接 push `Host_Win`，必须通过 PR 并得到你的审核；只有仓库管理员（你）保留直接维护权限。

## License
本项目采用 [MIT License](https://github.com/CwaysY/Jellyfish_Tuner/blob/Host_Win/LICENSE) 开源（固件仓库中的第三方库按其各自许可证执行）。

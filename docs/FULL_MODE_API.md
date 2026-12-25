# JellyCore 保留的完整版后端 API 清单

> `JellyCore` 分支的前端默认仅展示**青春版（电机 + 外置 IMU + 通信检测 + 兵种配置向导）**以保证跨兵种可移植性；  
> 以下完整版后端模块与 RPC 接口**已原样保留**，后续有需要的同学可在此基础上自行开发完整版 UI 或专属标定插件，无需重写底层 SWD / OpenOCD / 串口 / Git 驱动。

---

## 1. 架构分工

- **默认轻量引擎**：`backend/core_engine.js`（启动即加载，零哨兵依赖，按 `profiles/*.profile.json` 驱动）。
- **零 JS 扫描与校验引擎**：`backend/profile_scanner.js`。
- **完整版保留模块**（按需懒加载，不拖慢青春版启动）：
  - `backend/calibrator.js`（`TunerEngine`：哨兵标定扫角/扫高、RAM 热写、达妙 CAN 写零/清错、双板/小电脑通信测试）
  - `backend/config_manager.js`（C/H 源码宏回写、备份回滚、`cube-cmake` 构建）
  - `backend/elf_inspector.js`（完整 DWARF 偏移解析与 `JFT1` 解码）
  - `backend/dm_imu_protocol.js` + `bin/serial_bridge.exe`（DM-IMU 串口协议）
  - `backend/github_manager.js` + `backend/git_cred_helper.js`（GitHub 登录与 Git 工作台）

---

## 2. 运行期自省接口

调用 `POST /api/rpc`（`{ "method": "api.manifest" }`）即可实时获取当前服务暴露的青春版 API 与保留的完整版 API 列表。

---

## 3. RPC 接口分组

### A. JellyCore 青春版核心 API（默认界面使用）

| 方法 | 说明 |
| :--- | :--- |
| `status.get` | 获取连接态、探针列表、当前 Profile、解析摘要、芯片平台预设 |
| `probes.list` / `openocd.killAll` | 枚举 SWD 探针、清理残留 OpenOCD |
| `connect` / `disconnect` | 按当前 Profile 的 `targetCfg` 建立/断开不停机 SWD 连接 |
| `comm.runTest` | 按 `commId` 执行当前 Profile 中声明的双向令牌或只读在线检测 |
| `profile.list` / `get` / `save` / `delete` / `select` | 多兵种 Profile 增删改查与即时切换 |
| `profile.browseElf` / `scanElf` / `validate` | 原生选择 `.elf`、自动扫描电机/IMU/通信变量、中文一键体检 |
| `toolchain.inspect` / `browseFolder` / `scan` / `applyConfig` / `addToPath` | 工具链检测与 Windows PATH 安全写入 |
| `config.savePreferences` / `export.csv` / `system.shutdown` | 偏好保存、CSV 导出、优雅退出 |

### B. 保留的完整版后端 API（供后续二次开发直接调用）

| 分类 | RPC 方法 |
| :--- | :--- |
| **工程配置与回滚** | `config.save`, `config.read`, `config.dryRunPatch`, `config.applyPatch`, `config.backups.list`, `config.backups.rollback` |
| **构建、烧录与签名** | `elf.inspect`, `build.run`, `flash.run` |
| **实时控制与标定** | `ram.write`, `dm.calibCmd`, `comm.dualTest`, `comm.pcTest`, `calib.pitchLimit.start`, `calib.pitchLimit.stop`, `calib.pitchGravity.start`, `calib.chassisImuFlat`, `calib.chassisLegZero`, `calib.chassisTauArm.start`, `calib.abort`, `calib.swLegExtract` |
| **USB 串口 / DM-IMU** | `serial.list`, `serial.open`, `serial.close`, `serial.sendHex`, `dmImu.cmd` |
| **外部官方工具** | `desktopTool.launch` |
| **GitHub / Git 工作台** | `github.status`, `github.loginToken`, `github.loginGcm`, `github.logout`, `github.openExternal`, `git.overview`, `git.graph`, `git.commitDetail`, `git.diff`, `git.stage`, `git.unstage`, `git.discard`, `git.commit`, `git.fetch`, `git.pull`, `git.push`, `git.checkout`, `git.deleteBranch`, `git.stash`, `git.checkUpdate`, `host.checkUpdate`, `host.pullAndRestart` |

> 如需参考原版哨兵完整前端界面实现，可在仓库中查看或切回 `Host_Win` 分支。

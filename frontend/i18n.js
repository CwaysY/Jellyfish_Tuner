// Bilingual dictionary (Simplified Chinese / English) for JellyCore (Youth/Lite Portable Edition).
"use strict";

(function () {
  const LANG_STORAGE_KEY = "jc_ui_lang";
  const I18N = {
    zh: {
      "top.profile": "兵种",
      "top.probe": "探针",
      "top.connect": "连接 SWD",
      "top.disconnect": "断开",
      "top.wizard": "兵种配置向导",
      "top.toolchain": "工具链",
      "top.swd_off": "SWD 未连",
      "top.swd_on": "SWD 已连",
      "top.settings_title": "设置：语言 / 字体大小 / 系统字体",
      "badge.core": "青春版 · 可移植",

      "sec.comm": "通信状态总览",
      "sec.comm_sub": "实时监测 SWD、CAN 总线错误计数器与 Profile 中配置的板间/外设通信链路",
      "sec.imu": "外置传感器 / 姿态 IMU",
      "sec.imu_sub": "自动按当前兵种配置渲染外置陀螺仪与姿态数据",
      "sec.motors_empty_title": "尚未配置电机",
      "sec.motors_empty_desc": "点击右上角「兵种配置向导」，选中你的 STM32 固件 *.elf 文件，即可自动识别并勾选实际电机、IMU 和通信链路（无需懂前端或改代码）。",
      "sec.open_wizard": "打开兵种配置向导",

      "comm.swd_title": "SWD 调试链路",
      "comm.can_title": "CAN 总线硬件状态",
      "comm.test": "测试",
      "comm.reset_fails": "清零",
      "comm.offline": "未连接",
      "comm.online": "● 正常在线",
      "comm.ok": "正常",
      "comm.warn": "存在告警",
      "comm.err": "故障 / 离线",
      "comm.standby": "待机",

      "wiz.title": "兵种配置向导（零代码 · 按实际 ELF 自动识别）",
      "wiz.subtitle": "选择你当前兵种编译出的 *.elf（需开启 -g），自动列出所有真实电机、外置 IMU 和通信变量，勾选保存即刻可用。",
      "wiz.manage_lbl": "当前配置",
      "wiz.btn_new": "+ 新建配置",
      "wiz.btn_del": "删除当前",
      "wiz.step1": "1. 基础信息与固件 ELF",
      "wiz.id_lbl": "配置 ID (英文/数字)",
      "wiz.name_lbl": "显示名称",
      "wiz.target_lbl": "芯片平台",
      "wiz.elf_lbl": "固件 ELF 文件",
      "wiz.browse_elf": "浏览 *.elf",
      "wiz.scan_elf": "扫描实际电机与设备",
      "wiz.step2": "2. 勾选本车实际电机、外置 IMU 与通信检测",
      "wiz.sel_named": "仅选真实命名电机",
      "wiz.sel_all": "全选",
      "wiz.sel_none": "清空",
      "wiz.add_motor_ph": "手动输入电机变量名 (如 wheel_lf)",
      "wiz.add_imu_ph": "手动输入 IMU 变量名 (如 dm_imu_data)",
      "wiz.add_btn": "+ 添加",
      "wiz.grp_motors": "电机列表",
      "wiz.grp_imus": "外置 IMU / 姿态传感器",
      "wiz.grp_comms": "通信检测链路",
      "wiz.adv_title": "高级：自定义结构体字段映射（structAdapters，可留空）",
      "wiz.step3": "3. 一键体检并保存启用",
      "wiz.validate_btn": "一键体检",
      "wiz.save_btn": "保存并启用",
      "wiz.close": "关闭",

      "set.title": "界面与显示设置",
      "set.lang_lbl": "界面语言 / Language",
      "set.size_lbl": "字体大小 / Font Size",
      "set.font_lbl": "系统字体 / Font Family",
      "set.reset": "恢复默认",
      "set.done": "完成",

      "tc.title": "工具链检测与环境变量配置",
      "tc.scan_ph": "输入或选择工具链文件夹（如 C:\\Toolchain）...",
      "tc.browse": "选择文件夹扫描",
      "tc.scan_btn": "扫描路径",
      "tc.rescan": "重新探测",
      "tc.apply_path": "一键写入 PATH",
      "tc.save_cfg": "保存到上位机配置",
      "tc.note": "提示：仅连接已缓存的哨兵示例 ELF 只需要内置 OpenOCD；扫描其他兵种自定义 ELF 需配置 arm-none-eabi-gdb 与 arm-none-eabi-nm。",

      "foot.left": "JellyCore 青春版 · 仅电机、外置 IMU 与通信状态｜完整版后台 API 已保留（见 docs/FULL_MODE_API.md）",
      "log.toggle": "运行日志",
      "log.clear": "清空",
    },
    en: {
      "top.profile": "Profile",
      "top.probe": "Probe",
      "top.connect": "Connect SWD",
      "top.disconnect": "Disconnect",
      "top.wizard": "Robot Wizard",
      "top.toolchain": "Toolchain",
      "top.swd_off": "SWD Offline",
      "top.swd_on": "SWD Online",
      "top.settings_title": "Settings: Language / Font Size / Font",
      "badge.core": "LITE · PORTABLE",

      "sec.comm": "Communication Overview",
      "sec.comm_sub": "Live SWD, CAN hardware ESR counters, and profile-configured inter-board / peripheral links",
      "sec.imu": "External Sensors / IMUs",
      "sec.imu_sub": "Dynamically rendered from the active robot profile",
      "sec.motors_empty_title": "No Motors Configured Yet",
      "sec.motors_empty_desc": "Open Robot Wizard, pick your STM32 firmware *.elf file, and check the actual motors, IMUs, and comm links — zero JS or manual JSON required.",
      "sec.open_wizard": "Open Robot Wizard",

      "comm.swd_title": "SWD Debug Link",
      "comm.can_title": "CAN Hardware Status",
      "comm.test": "Test",
      "comm.reset_fails": "Reset",
      "comm.offline": "Offline",
      "comm.online": "● Online",
      "comm.ok": "OK",
      "comm.warn": "Warning",
      "comm.err": "Fault / Offline",
      "comm.standby": "Standby",

      "wiz.title": "Robot Profile Wizard (Zero-JS · Auto ELF Scan)",
      "wiz.subtitle": "Pick your robot's *.elf (compiled with -g) to auto-detect real motors, IMUs, and comm test variables.",
      "wiz.manage_lbl": "Active Profile",
      "wiz.btn_new": "+ New",
      "wiz.btn_del": "Delete",
      "wiz.step1": "1. Basic Info & Firmware ELF",
      "wiz.id_lbl": "Profile ID",
      "wiz.name_lbl": "Display Name",
      "wiz.target_lbl": "MCU Target",
      "wiz.elf_lbl": "Firmware ELF",
      "wiz.browse_elf": "Browse *.elf",
      "wiz.scan_elf": "Scan ELF Devices",
      "wiz.step2": "2. Check Motors, IMUs & Comm Links",
      "wiz.sel_named": "Named Motors Only",
      "wiz.sel_all": "Select All",
      "wiz.sel_none": "Clear",
      "wiz.add_motor_ph": "Add motor symbol (e.g. wheel_lf)",
      "wiz.add_imu_ph": "Add IMU symbol (e.g. dm_imu_data)",
      "wiz.add_btn": "+ Add",
      "wiz.grp_motors": "Motors",
      "wiz.grp_imus": "External IMUs",
      "wiz.grp_comms": "Comm Checks",
      "wiz.adv_title": "Advanced: Custom Struct Field Adapters (optional JSON)",
      "wiz.step3": "3. Validate & Save",
      "wiz.validate_btn": "Validate",
      "wiz.save_btn": "Save & Activate",
      "wiz.close": "Close",

      "set.title": "Display & Language Settings",
      "set.lang_lbl": "Language",
      "set.size_lbl": "Font Size",
      "set.font_lbl": "System Font",
      "set.reset": "Reset Defaults",
      "set.done": "Done",

      "tc.title": "Toolchain Detection & Windows PATH",
      "tc.scan_ph": "Enter or browse toolchain folder...",
      "tc.browse": "Browse & Scan",
      "tc.scan_btn": "Scan Path",
      "tc.rescan": "Rescan",
      "tc.apply_path": "Add to PATH",
      "tc.save_cfg": "Save Paths",
      "tc.note": "Tip: Viewing cached sample ELFs only needs bundled OpenOCD; scanning custom robot ELFs requires arm-none-eabi-gdb & arm-none-eabi-nm.",

      "foot.left": "JellyCore Lite · Motors, IMUs & Comm Only | Full-mode backend APIs preserved (see docs/FULL_MODE_API.md)",
      "log.toggle": "Logs",
      "log.clear": "Clear",
    },
  };

  let curLang = "zh";
  try {
    const saved = localStorage.getItem(LANG_STORAGE_KEY);
    if (saved === "zh" || saved === "en") curLang = saved;
  } catch {}

  function t(key) {
    return (I18N[curLang] && I18N[curLang][key]) || (I18N.zh && I18N.zh[key]) || key;
  }
  function tl(zh, en) {
    return curLang === "en" ? en : zh;
  }
  function getUiLang() { return curLang; }
  function setUiLang(lang) {
    curLang = lang === "en" ? "en" : "zh";
    try { localStorage.setItem(LANG_STORAGE_KEY, curLang); } catch {}
    document.documentElement.lang = curLang === "en" ? "en" : "zh-CN";
  }
  function applyI18nToDom() {
    document.querySelectorAll("[data-i18n]").forEach((el) => { el.textContent = t(el.dataset.i18n); });
    document.querySelectorAll("[data-i18n-placeholder]").forEach((el) => { el.placeholder = t(el.dataset.i18nPlaceholder); });
    document.querySelectorAll("[data-i18n-title]").forEach((el) => { el.title = t(el.dataset.i18nTitle); });
  }

  window.JC_I18N = { t, tl, getUiLang, setUiLang, applyI18nToDom };
})();

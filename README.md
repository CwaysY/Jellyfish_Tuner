# Jellyfish Tuner

> **寮€婧愪粨搴?*锛歔`CwaysY/Jellyfish_Tuner`](https://github.com/CwaysY/Jellyfish_Tuner)锛坄Host_Win` 鍒嗘敮锛夈€傛杩庢満姊般€佺‖浠跺拰鐢垫帶鍚屽涓嬭浇浣跨敤銆?
闈㈠悜 `suspension_infantry`锛堝摠鍏?`SENTRY` / 1姝ュ叺 `FIRST` / 8姝ュ叺 `EIGHTH`锛夌殑妗岄潰 SWD 瀹炴椂瑙傛祴銆佽皟鍙傘€佹爣瀹氫笌鍥轰欢鐑у綍涓婁綅鏈恒€?
## 涓€銆佺粰鏈烘 / 纭欢鍚屽锛氬彧瑙傛祴锛堟棤闇€鍥轰欢婧愮爜锛屾棤闇€瀹夎宸ュ叿閾撅級

涓婁綅鏈虹洰褰曞凡缁忓唴缃簡鍙娴嬫墍闇€鐨勫叏閮ㄦ枃浠讹細

- **渚挎惡鐗?Node.js**锛歚bin\node\node.exe`锛堟棤闇€鍙﹀瀹夎 Node.js锛夛紱
- **OpenOCD**锛歚bin\tools\openocd\bin\openocd.exe`锛堝惈 `openocd\scripts`锛岃嚜鍔ㄨ瘑鍒负鈥滃唴缃粍浠垛€濓紝鏃犻渶閰嶇疆 PATH锛夛紱
- **浜戝彴 / 搴曠洏鏉?ELF 鍙婇瑙ｆ瀽缂撳瓨**锛?  - `data\firmware\gimbal\basic_framework.elf.elf`
  - `data\firmware\chassis\basic_framework.elf.elf`
  - `data\elf_cache\<ELF SHA256 鍓?6浣?.json`锛堝凡鐢卞紑鍙戞満鎻愬墠瑙ｆ瀽濂界鍙峰湴鍧€涓庣粨鏋勪綋鍋忕Щ锛岃娴嬬涓嶉渶瑕?`arm-none-eabi-gdb / nm`锛夈€?
### 1. 涓嬭浇涓庡惎鍔?
1. 鎵撳紑 GitHub 浠撳簱椤甸潰锛?https://github.com/CwaysY/Jellyfish_Tuner>锛岀偣鍑?**Code 鈫?Download ZIP** 涓嬭浇鏈€鏂板帇缂╁寘骞跺畬鏁磋В鍘嬶紱鎴栬€咃細
   ```powershell
   git clone -b Host_Win --single-branch https://github.com/CwaysY/Jellyfish_Tuner.git D:\Jellyfish_Tuner
   ```
2. 鍙屽嚮鏍圭洰褰曠殑 [`Start_JellyfishTuner.bat`](Start_JellyfishTuner.bat)銆傞娆″惎鍔ㄤ細鑷姩浣跨敤 Windows 鑷甫鐨?.NET Framework 4.x `csc.exe` 缂栬瘧 `JellyfishTuner.exe` 涓?`bin\serial_bridge.exe`锛岀劧鍚庢墦寮€涓婁綅鏈虹獥鍙ｏ紱涔嬪悗姣忔鍚姩涔熶細鑷姩閲嶆柊缂栬瘧杩欎袱涓?exe锛屼繚璇佷笌婧愮爜涓€鑷淬€?3. **杩愯鐜蹇呴』瀹夎 Microsoft Edge**锛圵indows 10/11 涓€鑸嚜甯︼紱绮剧畝绯荤粺鑻ユ病鏈夛紝璇峰厛瀹夎 Edge锛夈€備笂浣嶆満鐣岄潰鐢卞惎鍔ㄥ櫒璋冪敤 Edge 鐨?`--app=` 妯″紡娓叉煋鎴愮嫭绔嬫闈㈢獥鍙ｏ紙娌℃湁娴忚鍣ㄦ爣绛炬爮/鍦板潃鏍忥紝骞剁鐢ㄤ簡 Edge 鍚屾/鐧诲綍鎻愮ず锛夈€傞櫎 Edge 澶栵紝涓嶉渶瑕佸畨瑁?Node.js銆丆Make銆丯inja銆丄RM-GCC 鎴?OpenOCD锛堝畠浠凡鍐呯疆鎴栬嚜甯︼級锛涢娆″惎鍔ㄦ湰鍦扮紪璇?exe 闇€瑕?.NET Framework 4.x锛圵indows 閫氬父鑷甫锛屼粨搴撳彟甯?`bin\prebuilt` 棰勭紪璇戝厹搴曪級銆?4. 棣栨鍚姩浼氳嚜鍔ㄧ敓鎴?`data\config.json`锛堟潵鑷?`config.example.json`锛夈€傚叾涓?`workspaceDir` / `elfPath` 绛夎矾寰勬槸寮€鍙戞満鐨勫浐浠跺伐绋嬭矾寰勶紱**鍙娴嬫椂鍙互蹇界暐**锛屼笂浣嶆満浼氳嚜鍔ㄥ洖閫€鍒?`data\firmware` 閲屽唴缃殑瀵瑰簲鏉垮瀷 ELF銆?
### 2. 鍙娴嬬殑鎿嶄綔姝ラ

1. 鎻掍笂 CMSIS-DAP / DAP-Link 璋冭瘯鍣紙USB锛夈€?2. 鎵撳紑涓婁綅鏈猴紝鍦ㄩ《閮ㄩ€夋嫨**鐩爣鏉?*锛歚浜戝彴鏉?GIMBAL` 鎴?`搴曠洏鏉?CHASSIS`锛堝繀椤讳笌褰撳墠杩炴帴鐨勬澘瀛愪竴鑷达級锛屾帰閽堜笅鎷夋淇濇寔榛樿鍗冲彲锛堝彧鏈?1 涓帰閽堟椂鑷姩閫変腑锛夈€?3. 鐐瑰嚮 **杩炴帴 SWD**銆?   - 濡傛灉寮瑰嚭鈥滃伐鍏烽摼缂哄け璀﹀憡鈥濓紙渚嬪缂哄皯 `arm-none-eabi-gdb / nm` 鎴?VS Code 鎵╁睍锛夛細**蹇界暐鍗冲彲**锛屽彧瑙傛祴涓嶉渶瑕佸畠浠紝绋嬪簭浼氱户缁繛鎺ワ紱
   - 濡傛灉鎻愮ず鎵句笉鍒?ELF锛氱‘璁ら《閮ㄩ€夋嫨鐨勬澘鍨嬩笌浠撳簱涓?`data\firmware` 涓嬬殑 ELF 瀵瑰簲锛屽苟纭涓嬭浇鐨勬槸鏈€鏂?`Host_Win` 鍒嗘敮銆?4. 杩炴帴鎴愬姛鍚庡嵆鍙湪浠〃鐩樸€佹洸绾裤€佺數鏈虹姸鎬併€佸弬鏁伴〉闈㈠疄鏃舵煡鐪嬫暟鎹紱鎸夌┖鏍奸敭鍙Е鍙戣蒋浠舵€ュ仠銆?5. 鑻ユ彁绀烘帰閽堟湭妫€娴嬪埌锛氱偣鍑绘帰閽堥€夋嫨妗嗘梺鐨勫埛鏂版寜閽紱CMSIS-DAP v2 璋冭瘯鍣ㄥ湪閮ㄥ垎鏂扮數鑴戜笂闇€瑕佸厛鐢?Zadig 瀹夎涓€娆?**WinUSB** 椹卞姩锛圕MSIS-DAP v1 HID 妯″紡鍏嶉┍锛夈€?6. 鎺㈤拡璇嗗埆涓嶅啓姝?VID/PID锛氫細璇诲彇 Windows 涓婃姤鐨勪骇鍝佸悕鍜屾帴鍙ｇ被鍨嬶紙濡?`ATK-HS-V3-CMSIS-DAP`銆乣CMSIS-DAP`銆乣DAPLink`銆乣ST-Link`銆乣J-Link`銆乣WCH-Link` 鍙?WinUSB/HID 璋冭瘯鎺ュ彛锛夛紝涓嶅悓鍝佺墝鐨勮皟璇曞櫒搴旇兘鑷姩鍑虹幇鍦ㄦ帰閽堝垪琛ㄤ腑锛涙湭鐭ュ搧鐗屾寜 CMSIS-DAP 澶勭悊銆?
> 瑙傛祴鍙渶瑕佲€滆皟璇曞櫒 + OpenOCD + 涓庢澘鍐呭浐浠跺尮閰嶇殑 ELF/瑙ｆ瀽缂撳瓨鈥濓紝涓嶉渶瑕?`workspaceDir` 鍥轰欢婧愮爜锛屼篃涓嶉渶瑕佺紪璇戝伐鍏烽摼銆?
## 浜屻€佸伐鍏烽摼妫€娴嬩笌鐩綍鎵弿

宸ュ叿閾炬娴嬫敮鎸佷互涓嬪伐鍏凤細

| 宸ュ叿 | 鐢ㄩ€?| 璇存槑 |
|---|---|---|
| `openocd.exe` | 瑙傛祴 / 鐑у綍 | **宸插唴缃?*浜?`bin\tools\openocd\bin\openocd.exe`锛岃嚜鍔ㄤ紭鍏堣瘑鍒紙鏄剧ず鈥滃唴缃粍浠垛€濓級 |
| `arm-none-eabi-gdb.exe` / `arm-none-eabi-nm.exe` | 瑙ｆ瀽鏂?ELF 鐨?DWARF 绗﹀彿涓庡亸绉?| 鍐呯疆涓ゆ澘 ELF 宸叉湁棰勮В鏋愮紦瀛橈紱鍙湁鏂扮紪璇?鏈紦瀛樼殑 ELF 鎵嶉渶瑕?|
| VS Code STM32Cube 鎵╁睍锛坄cube-cmake.exe` + `cube.exe`锛?| 缂栬瘧鍥轰欢 | 鑷姩妫€娴嬫湰鏈?`~/.vscode/extensions` 涓嬬殑 STM32Cube 鎵╁睍锛屼紭鍏堜娇鐢ㄤ笌 VS Code 鐩稿悓鐨?`cube-cmake --build build/Debug --` |
| `cmake.exe` / `ninja.exe` / `arm-none-eabi-gcc.exe` / `arm-none-eabi-readelf.exe` | 缂栬瘧鍥為€€ / 鍙€夊伐鍏?| 浠呬綔涓烘棤 VS Code 鎵╁睍鏃剁殑鍥為€€妫€娴?|

### 妫€娴嬮『搴忎笌鎵弿璇存槑

- 浼樺厛绾э細**鏈鎵嬪姩鎵弿鐩綍** > **涓婁綅鏈哄唴缃粍浠?* > `data/config.json` 閰嶇疆 > 绯荤粺 PATH銆?- 鍦ㄣ€愬伐鍏烽摼妫€鏌ャ€戜腑鐐瑰嚮 **馃搨 閫夋嫨鏂囦欢澶规壂鎻?* 浼氬脊鍑虹嫭绔嬬殑 Windows鈥滄祻瑙堟枃浠跺す鈥濊祫婧愮鐞嗗櫒瀵硅瘽妗嗭紙缃《鏄剧ず锛屼笉浼氳棌鍒?Edge 绐楀彛鍚庨潰锛夛紝**榛樿鎵撳紑涓婁綅鏈烘牴鐩綍**锛堝嵆 `Jellyfish_Tuner` 鎵€鍦ㄧ洰褰曪級锛涗篃鍙互鐩存帴鐐瑰嚮鈥滄壂鎻忚矾寰勨€濇壂鎻忚緭鍏ユ涓殑鐩綍锛堥粯璁ゅ悓鏍锋槸涓婁綅鏈烘牴鐩綍锛夈€?- 鎵弿浼氶€掑綊鏌ユ壘瀛愮洰褰曚腑鐨勪笂杩?exe锛岃烦杩囩鍙烽摼鎺ュ拰绯荤粺澶х洰褰曪紱甯?10 绉掕秴鏃朵繚鎶わ紝瓒呮椂浼氭彁绀哄苟鍋滄锛屼笉浼氬崱姝汇€?- **缂哄け宸ュ叿閾惧彧璀﹀憡銆佷笉闃绘鎿嶄綔**锛氳繛鎺?SWD 鍙湡姝ｄ緷璧?OpenOCD锛堝凡鍐呯疆锛夛紱缂栬瘧/鐑у綍鐩稿叧宸ュ叿缂哄け鏃朵細缁欏嚭榛勮壊璀﹀憡骞剁户缁皾璇曘€?- 鈥滀竴閿厤缃幆澧冨彉閲忊€濆彧鐢ㄤ簬鎶?*澶栭儴**宸ュ叿鐩綍鍐欏叆 Windows PATH锛涘鏋滃彧璇嗗埆鍒板唴缃?OpenOCD锛屽畠浼氫繚鎸佺鐢ㄥ苟鎻愮ず鈥滃唴缃粍浠舵棤闇€ PATH鈥濓紝杩欎笉鏄晠闅溿€傞渶瑕佺紪璇戞椂璇峰畨瑁?VS Code STM32Cube 鎵╁睍鍜?ARM 宸ュ叿閾撅紝鎴栨壂鎻忓寘鍚繖浜涘伐鍏风殑鐩綍锛岀劧鍚庡啀閰嶇疆銆?
## 涓夈€佸浐浠舵洿鏂板悗濡備綍鍒锋柊 ELF 缂撳瓨

- 姣忔閫氳繃涓婁綅鏈?*鎴愬姛鐑у綍**锛坄鐑у綍 build/Debug 褰撳墠 ELF` 鎴?`鍒囨崲瀹?+ 缂栬瘧骞剁儳褰昤锛夊悗锛屼細鑷姩鎶婃湰娆＄儳褰曠殑 ELF 澶嶅埗鍒帮細
  - 浜戝彴鏉匡細`data\firmware\gimbal\basic_framework.elf.elf`
  - 搴曠洏鏉匡細`data\firmware\chassis\basic_framework.elf.elf`
  - 骞舵洿鏂?`data\firmware\manifest.json`锛堣褰曟澘鍨嬨€丼HA256銆佸浐浠剁紪璇戞椂闂淬€佷繚瀛樻椂闂寸瓑锛夛紱
  - 鍚屾椂 `data\elf_cache\<sha鍓?6浣?.json` 浼氫繚瀛樿 ELF 鐨勯瑙ｆ瀽缁撴灉銆?- 褰撳墠浠撳簱鍐呯疆鐨勪袱浠?ELF锛氭渶杩戜竴娆＄儳褰曠殑 **GIMBAL**锛?026-12-15 19:44:34 鏋勫缓锛夊拰涓鸿ˉ榻愮紦瀛樼敱褰撳墠婧愮爜鏋勫缓鐨?**CHASSIS**锛?026-12-15 22:42:15 鏋勫缓锛夈€?- 濡傛灉鍥轰欢浠ｇ爜鏀逛簡锛岃鍦ㄥ紑鍙戞満鐢ㄤ笂浣嶆満閲嶆柊鐑у綍涓€娆″搴旀澘鍨嬶紝鐒跺悗鎶婃洿鏂板悗鐨?`data\firmware` 涓?`data\elf_cache` 鎻愪氦鍒?`Host_Win` 鍒嗘敮锛涘叾浠栧悓瀛︿笅鎷夋洿鏂版垨閲嶆柊涓嬭浇鍘嬬缉鍖呭嵆鍙娴嬫柊鍥轰欢銆?- `data\firmware` 涓?`data\elf_cache` 绾冲叆 Git 璺熻釜锛沗data\config.json`銆乣data\_ready.json`銆乣data\edge_profile` 绛変粛涓烘湰鏈哄拷鐣ユ枃浠躲€?
## 鍥涖€佺粰鐢垫帶 / 鍥轰欢寮€鍙戯細缂栬瘧涓庣儳褰?
1. 缂栬瘧宸ュ叿閾撅細瀹夎 VS Code 骞跺畨瑁?**STM32CubeIDE for Visual Studio Code** 鎵╁睍锛堟彁渚?`cube-cmake` / `cube.exe`锛夛紝鎴栧湪鏈満閰嶇疆 `cmake.exe` 鍥為€€锛涘悓鏃跺湪 `data\config.json` 鐨?`workspaceDir` 鎸囧悜鍥轰欢浠撳簱璺緞锛堥粯璁ょず渚嬩负 `D:\Common_Project\suspension_infantry`锛夈€?2. 涓婁綅鏈烘寜閽細
   - **杩炴帴 SWD / 鏂紑 / 鎬ュ仠锛堢┖鏍硷級**锛?   - **鍒囨崲瀹?+ 缂栬瘧骞剁儳褰曞綋鍓嶆澘**锛氬厛淇敼 `application\robot_param.h` 涓殑 `SENTRY_GIMBAL_BOARD` / `SENTRY_CHASSIS_BOARD` 瀹忥紝鍐嶈嚜鍔ㄨ皟鐢?VS Code STM32Cube 鐨?`cube-cmake --build build/Debug --` 缂栬瘧 `build\Debug\basic_framework.elf.elf`锛岄殢鍚庣儳褰曞苟楠岀锛?   - **鍒囨崲瀹忓苟浠呯紪璇?Debug ELF**锛氬彧缂栬瘧涓嶇儳褰曪紱
   - **鐑у綍 build/Debug 褰撳墠 ELF**锛氬彧璇诲彇鐜版湁 ELF 鐑у綍锛屼笉缂栬瘧銆佷笉鏀规簮鐮併€?3. 缂栬瘧浜х敓鐨勬柊 ELF 闇€瑕?`arm-none-eabi-gdb.exe` / `arm-none-eabi-nm.exe` 鏉ヨВ鏋愮鍙峰拰缁撴瀯浣撳亸绉伙紱鑻ユ湭妫€娴嬪埌浼氬湪宸ュ叿閾炬鏌ヤ腑缁欏嚭璀﹀憡锛屽彲鎸囧畾鍖呭惈 ARM 宸ュ叿閾剧殑鐩綍銆?4. 浣跨敤鍓嶅缓璁厛纭鍥轰欢浠撳簱鎵€鍦ㄧ殑 VS Code 鑳芥甯哥紪璇戜竴娆★紙宸茬敓鎴?`build\Debug` 鎴?CMake preset `Debug` 鍙敤锛夈€?
## 浜斻€丟itHub 鑷姪鏇存柊涓庣洰褰曠粨鏋?
- 浠撳簱锛?https://github.com/CwaysY/Jellyfish_Tuner>锛屽垎鏀?`Host_Win`銆?- 棣栨閮ㄧ讲鍙敤锛?  ```powershell
  git clone -b Host_Win --single-branch https://github.com/CwaysY/Jellyfish_Tuner.git D:\Jellyfish_Tuner
  ```
- 宸插畨瑁呯幆澧冧笅锛屽彲鍦ㄤ笂浣嶆満銆怗itHub / 婧愮爜绠＄悊銆戦〉鐧诲綍 GitHub 鍚庣偣鍑?**猬?涓嬫媺 Host_Win 骞惰嚜鍔ㄩ噸鍚笂浣嶆満**锛氬悗鍙颁細鑷姩 `git pull`锛屾竻鐞嗘棫鍚姩鍣?鏃?Edge 绐楀彛锛屽繀瑕佹椂閲嶇紪 `JellyfishTuner.exe` 涓?`bin\serial_bridge.exe`锛岀劧鍚庨噸鏂板惎鍔紱杩囩▼璁板綍鍦?`logs\update.log`銆傛洿鏂板墠鑻ヤ笂浣嶆満鐩綍鏈夋湭鎻愪氦淇敼锛屽彲鍕鹃€夆€滄洿鏂板墠鑷姩 Stash鈥濄€?- **鍦ㄧ嚎妫€鏌?涓嬫媺鏇存柊浠呴€傜敤浜?`git clone` 閮ㄧ讲鐨勭洰褰曪紙鐩綍鍐呭繀椤绘湁 `.git`锛?*銆傞€氳繃 GitHub 椤甸潰 **Code 鈫?Download ZIP** 瑙ｅ帇寰楀埌鐨勭洰褰曚笉鏄?Git 浠撳簱锛岀偣鍑绘鏌?涓嬫媺鏇存柊浼氭彁绀衡€滃綋鍓嶄笂浣嶆満鐩綍鏄?ZIP 瑙ｅ帇鐗堟湰锛堟病鏈?.git 鐩綍锛夆€濓紱ZIP 鐢ㄦ埛璇风洿鎺ラ噸鏂颁笅杞芥渶鏂?ZIP 瑕嗙洊鏇挎崲锛堜繚鐣?`data\config.json`銆乣data\edge_profile` 绛夋湰鏈烘枃浠讹級锛屾垨鏀圭敤涓婇潰鐨?`git clone` 鏂瑰紡閲嶆柊閮ㄧ讲銆?- 涓婁綅鏈哄綋鍓嶇増鏈彿鏄剧ず鍦ㄥ乏涓嬭 **鈥滀笂浣嶆満鐗堟湰鈥?*锛堟牸寮忓 `v0.4.7`锛夛紱濡傛灉褰撳墠鐩綍鍙敤 Git 妫€鏌ユ洿鏂帮紝鐗堟湰鍙峰悗浼氳拷鍔犫€滄渶鏂扳€濇垨鈥滄湁鏇存柊 鈫揘鈥濄€?- 涓昏鏂囦欢锛?  - `JellyfishTuner.exe`锛氱獥鍙ｅ惎鍔ㄥ櫒锛堟湰鍦扮敱 `bin\launcher.cs` 缂栬瘧锛夛紱
  - `bin\node\node.exe`锛氬唴缃究鎼虹増 Node.js 杩愯鏃讹紱
  - `bin\tools\openocd\`锛氬唴缃?OpenOCD锛堣娴?鐑у綍鐢級锛?  - `backend\`锛歂ode 鍚庣锛圗LF 瑙ｆ瀽缂撳瓨銆丱penOCD Tcl 閫氫俊銆佽皟鍙傚啓鍥炪€丟itHub 绠＄悊锛夛紱
  - `frontend\`锛氱晫闈紱
  - `data\firmware\`銆乣data\elf_cache\`锛氬唴缃袱鏉?ELF 涓庨瑙ｆ瀽缂撳瓨锛?  - `scripts\build_exe.ps1`銆乣scripts\update_and_restart.ps1`锛氱紪璇?exe 涓庢洿鏂伴噸鍚剼鏈€?
## 鍏€佸父瑙侀棶棰?
- **鍚姩鎻愮ず鎵句笉鍒?`node.exe`**锛氭棫鐗堥棶棰橈紝v0.3.3 璧峰凡鍐呯疆 Node.js锛岄噸鏂颁笅杞芥渶鏂板帇缂╁寘鍗冲彲銆?- **棣栨鍚姩鎻愮ず `JellyfishTuner.exe` / `serial_bridge.exe` 缂哄け**锛氳纭宸叉妸 ZIP **瀹屾暣瑙ｅ帇**鍒板彲鍐欑洰褰曪紝涓嶈鐩存帴鍦ㄥ帇缂╁寘棰勮閲岃繍琛岋紱鍚姩鑴氭湰浼氭樉绀虹紪璇戣緭鍑哄苟鍐欏叆 `logs\build.log`銆倂0.4.1 璧峰鏋滄湰鏈?.NET 缂栬瘧澶辫触锛屼細鑷姩鐢ㄤ粨搴撹嚜甯︾殑 `bin\prebuilt\` 棰勭紪璇戞枃浠跺厹搴曘€傝嫢浠嶅け璐ワ紝璇锋妸 `logs\build.log` 鍙戠粰寮€鍙戣€呫€?- **閫夋枃浠跺す鐨勫脊绐楁壘涓嶅埌**锛氭棫鐗堝脊绐楀彲鑳借鎸傚埌 Edge 绐楀彛鍚庨潰锛泇0.3.5 宸叉敼涓虹嫭绔嬬殑鈥滄祻瑙堟枃浠跺す鈥濊祫婧愮鐞嗗櫒寮圭獥骞剁疆椤讹紝榛樿涓婁綅鏈虹洰褰曘€?- **涓轰粈涔堜换鍔＄鐞嗗櫒閲屾湁 Edge / 鎬庝箞涓嶆槸鏅€氭祻瑙堝櫒鏍囩椤?*锛氱晫闈㈡槸缃戦〉鍓嶇锛屽惎鍔ㄥ櫒浣跨敤 Windows 鑷甫鐨?Edge 浠?`--app=` 妯″紡娓叉煋鎴愮嫭绔嬫闈㈢獥鍙ｏ紙娌℃湁鏍囩鏍忓拰鍦板潃鏍忥紝浣跨敤鐙珛鐨?`data\edge_profile` 閰嶇疆鐩綍锛夈€倂0.4.1 璧峰惎鍔ㄥ弬鏁板凡鍔犲叆 `--disable-sync` 绛夐殧绂婚€夐」锛岄伩鍏嶅嚭鐜?Edge 鍚屾/鐧诲綍鎻愮ず銆?- **閫夋嫨鐩綍鎵弿涓嶅埌宸ュ叿**锛氱‘璁ょ洰褰曚腑瀛樺湪涓婅〃涓殑 exe 鏂囦欢锛沗backend` 鐩綍鍙湁 JS 鍚庣婧愮爜锛屾湰鏉ュ氨娌℃湁宸ュ叿閾炬枃浠躲€傚唴缃?OpenOCD 浼氱洿鎺ユ樉绀轰负鈥滃唴缃粍浠垛€濓紝涓嶉渶瑕佹壂鎻忋€?- **娌℃湁宸ュ叿閾捐繕鑳借繛鎺?SWD 鍚?*锛氬彧瑙傛祴鏃跺彲浠ャ€侽penOCD 鍜屼袱鏉?ELF 缂撳瓨宸茬粡鍐呯疆锛岀己灏戠紪璇戝伐鍏烽摼涓嶅奖鍝嶈繛鎺ワ紱瑕佺紪璇戝浐浠舵墠闇€瑕?VS Code STM32Cube 鎵╁睍鍜?ARM 瑙ｆ瀽宸ュ叿銆?- **鏂紑 SWD 鍚?OpenOCD 杩樹細鐣欏湪鍚庡彴鍚?*锛氫笉浼氥€傜偣鍑绘柇寮€鎴栬嚜鍔ㄦ柇绾挎椂锛屽悗鍙颁細缁撴潫鏈▼搴忓惎鍔ㄧ殑 `openocd.exe`锛堝繀瑕佹椂寮哄埗缁撴潫锛夛紝閲婃斁璋冭瘯鍣紱瀹冧笉浼氫富鍔ㄧ粨鏉?EmberProbe / Ozone 绛夊叾浠栧伐鍏峰惎鍔ㄧ殑 OpenOCD銆傚鏋滄娴嬪埌鍏朵粬 OpenOCD 杩涚▼锛岃繛鎺ユ椂浼氭彁绀猴紝鍙娇鐢ㄢ€滄竻鐞嗘畫鐣?OpenOCD鈥濇墜鍔ㄦ竻鐞嗐€?- **妫€鏌ユ洿鏂版彁绀衡€滃皻鏈垵濮嬪寲鈥濇槸浠€涔堟剰鎬?*锛氳鏄庡綋鍓嶄笂浣嶆満鐩綍涓嶆槸 Git 浠撳簱锛堥€氬父鏄?ZIP 瑙ｅ帇鐨勶級锛涘湪绾挎洿鏂版寜閽棤娉曚娇鐢紝璇烽噸鏂颁笅杞芥渶鏂?ZIP 鎴栨敼鐢?`git clone` 閮ㄧ讲锛屽叿浣撹绗簲鑺傘€?- **璋冨弬鍐欏洖婧愮爜**锛氶〉闈腑鐨勫弬鏁颁慨鏀逛細鍐欏叆鍥轰欢婧愮爜骞惰嚜鍔ㄥ浠斤紙`backups\`锛夛紝闇€瑕侀噸鏂扮紪璇戝苟鐑у綍鍚庢墠鍦ㄦ澘瀛愪笂鐢熸晥銆?
## 涓冦€佸崗浣滀笌鏉冮檺锛氬彧鍏佽閫氳繃 PR 鍚堝苟锛堜繚鎶?Host_Win锛?
浠撳簱宸插寘鍚?[`.github/CODEOWNERS`](.github/CODEOWNERS)锛屽皢鎵€鏈夋枃浠剁殑鎵€鏈夎€呰涓?`@CwaysY`銆傝鐪熸鍋氬埌鈥滃叾浠栦汉涓嶈兘鐩存帴 push锛屽繀椤荤粡浠撳簱鎵€鏈夎€呭悓鎰忊€濓紝杩橀渶瑕佸湪 GitHub 缃戦〉涓婅缃竴娆″垎鏀繚鎶わ紙浠撳簱鏂囦欢鏃犳硶浠ｅ姙杩欎竴姝ワ級锛?
1. 浠ヤ粨搴撴墍鏈夎€呰韩浠芥墦寮€ GitHub 浠撳簱 鈫?**Settings 鈫?Rules 鈫?Rulesets 鈫?New branch ruleset**锛?2. **Rule name** 濉緥濡?`protect-host-win`锛?*Enforcement status** 閫夋嫨 **Active**锛?3. **Target branches** 鐐瑰嚮 Add target 鈫?Include by pattern 鈫?濉啓 `Host_Win`锛堟垨娣诲姞榛樿鍒嗘敮锛夛紱
4. **Rules** 寤鸿鍕鹃€夛細
   - **Restrict deletions**锛堢姝㈠垹闄ゅ垎鏀級銆?*Block force pushes**锛堢姝㈠己鎺級锛?   - **Require a pull request before merging**锛?*Required approvals** = `1`锛?   - 鍕鹃€?**Dismiss stale pull request approvals when new commits are pushed**銆?*Require review from Code Owners**锛堝繀椤荤敱 `@CwaysY` 瀹℃牳锛夈€?*Require conversation resolution before merging**锛?   - **Restrict updates**銆?*Require linear history**銆丄utomated verification銆丼ecurity & Quality銆丷equire signed commits 鍧囧彲涓嶅嬀閫夛紱
5. **Bypass list**锛氱偣鍑?Add bypass 鈫?Roles 鈫?娣诲姞 **Repository admin**锛堟垨 Users 鈫?`CwaysY`锛夈€傝繖涓€姝ュ緢閲嶈锛氳繖鏍峰彧鏈変粨搴撶鐞嗗憳/浣犺嚜宸卞彲浠ョ户缁洿鎺ユ帹閫佹垨鍚堝苟锛涘叾浠栦汉涓嶈兘鐩存帴 push `Host_Win`锛屼篃鏃犳硶缁曡繃瀹℃牳銆傚鏋滀綘鎶?Bypass list 鐣欑┖锛岄偅涔堣繛浣犺嚜宸变篃蹇呴』閫氳繃 PR 涓旈渶瑕佸埆浜哄鎵癸紝鏃犳硶鑷繁鎺ㄩ€侊紱
6. 鐐瑰嚮 **Create** 淇濆瓨锛涙敞鎰忎笉瑕佺粰鍏朵粬 Write 鍗忎綔鑰呭姞鍏?Bypass list銆?
鍗忎綔鑰呮潈闄愬缓璁細

- **鏈€鐪佷簨銆佹渶瀹夊叏**锛氫笉鎶婂埆浜哄姞涓?collaborator銆備粨搴撴槸鍏紑鐨勶紝鍏朵粬鍚屽鍙互 **Fork** 浠撳簱 鈫?鍦ㄨ嚜宸辩殑鍒嗘敮淇敼 鈫?鍚?`CwaysY/Jellyfish_Tuner` 鐨?`Host_Win` 鍒嗘敮鎻愪氦 Pull Request锛屽彧鏈変綘鏈汉鑳藉鏍稿苟鍚堝苟锛?- 濡傛灉纭疄闇€瑕佽鏌愪簺鍚屽鐩存帴鍚戜笂娓镐粨搴撴帹閫佸垎鏀紝鍐嶆妸浠栦滑鍔犱负 **Write** 鏉冮檺锛堜笉瑕佺粰 Admin锛夈€備繚鎶ょ敓鏁堝悗浠栦滑鍙兘鎺ㄩ€佽嚜宸辩殑鍒嗘敮骞跺紑 PR锛屼笉鑳界洿鎺?push `Host_Win`锛?- 鍗忎綔鑰呮彁浜ゆ祦绋嬶細
  ```powershell
  git clone -b Host_Win --single-branch https://github.com/CwaysY/Jellyfish_Tuner.git
  cd Jellyfish_Tuner
  git checkout -b fix/your-change
  git add .
  git commit -m "vX.Y.Z 璇存槑鏀瑰姩"
  git push origin fix/your-change
  ```
  鐒跺悗鍦?GitHub 鍒涘缓 Pull Request 鍒?`Host_Win`锛岀瓑寰?`@CwaysY` 瀹℃牳鍚堝苟銆?
> 娉ㄦ剰锛歓IP 涓嬭浇鐨勭敤鎴锋湰鏉ュ氨娌℃湁浠撳簱鍐欐潈闄愶紱浠栦滑濡傞渶璐＄尞鍙兘閫氳繃 Fork + PR銆傝鍒欏紑鍚悗锛屼笉鍦?Bypass list 涓殑鍏朵粬鐢ㄦ埛閮芥棤娉曠洿鎺?push `Host_Win`锛屽繀椤婚€氳繃 PR 骞跺緱鍒颁綘鐨勫鏍革紱鍙湁浠撳簱绠＄悊鍛橈紙浣狅級淇濈暀鐩存帴缁存姢鏉冮檺銆?
## License
鏈」鐩噰鐢?[MIT License](https://github.com/CwaysY/Jellyfish_Tuner/blob/Host_Win/LICENSE) 寮€婧愶紙鍥轰欢浠撳簱涓殑绗笁鏂瑰簱鎸夊叾鍚勮嚜璁稿彲璇佹墽琛岋級銆?

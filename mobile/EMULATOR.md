# 本机安卓模拟器环境（AVD `vocab35`）

> 2026-11-20：为给 C 盘腾空间，SDK 已从 `%LOCALAPPDATA%\Android\Sdk` 搬到 `D:\Android\Sdk`，AVD 已从 `%USERPROFILE%\.android\avd` 搬到 `D:\Android\avd`；用户态的 `ANDROID_HOME`、`ANDROID_SDK_ROOT`、`ANDROID_AVD_HOME` 已指向新位置，下文的路径变量按此展开；`android/local.properties` 已同步为 `sdk.dir=D:/Android/Sdk`。

记录时间：2026-10-02。文中路径用环境变量表示，命令均为在本机实测可用的形式；体积类数字不写死，末尾给了重新测量的命令。

## 结论

模拟器是 Google 官方的 Android Emulator（AOSP 组件，QEMU 衍生品），安装在标准 SDK 目录，与 ZCode 没有绑定关系，也没有经过 ZCode 改名或重打包。整个 SDK 目录内搜不到任何 ZCode 相关标识，`emulator/LICENSE` 与 `licenses/` 下都是 Google 的标准授权文件。

ZCode 在这里扮演的角色是 provisioning + 驱动：它通过 SDK 自带的 `cmdline-tools` 装好 emulator、platform-tools、system-images、ndk 等组件，创建并启动 AVD，再用 adb 把 `mobile/android` 构建出的 APK 推上去跑。因此需要从 ZCode「提取」模拟器这件事没有对象——组件本来就是独立可执行的。ZCode 自身的发布包里 `resources/tools` 只含 cua-helper、ripgrep、ugrep 三样，其 `zcode.cjs` 中出现的 `--android-sdk`、`--emulator` 是 Flutter CLI 的参数补全表。

## 组件位置

| 用途 | 路径 |
|---|---|
| 模拟器主程序 | `%ANDROID_HOME%\emulator\emulator.exe` |
| QEMU 后端 | `%ANDROID_HOME%\emulator\qemu\windows-x86_64\qemu-system-x86_64.exe` |
| adb | `%ANDROID_HOME%\platform-tools\adb.exe` |
| 系统镜像 | `%ANDROID_HOME%\system-images\android-35\default\x86_64\` |
| 命令行套件（sdkmanager / avdmanager） | `%ANDROID_HOME%\cmdline-tools\latest\bin\` |
| NDK（构建 libnode.so 用） | `%ANDROID_HOME%\ndk\` |
| AVD 定义与磁盘 | `%ANDROID_AVD_HOME%\vocab35.avd\` |

## AVD `vocab35` 参数

摘自 `config.ini`：设备 `pixel_6`（Google），`hw.cpu.arch = x86_64`、`hw.cpu.ncore = 4`，`abi.type = x86_64`，镜像 `image.sysdir.1 = system-images\android-35\default\x86_64\`（tag `default`，非 Play Store 镜像，`PlayStore.enabled = no`），`disk.dataPartition.size = 6442450944`，`fastboot.forceFastBoot = yes`，`hw.gpu.mode = auto`。

启动实参就两项，没有多余开关：

```
emulator.exe -avd vocab35
```

`vocab35.avd/emu-launch-params.txt` 的第一行记录了发起目录为本项目根（`%USERPROFILE%\Other\Programs\VocabApp`），可用于确认某个模拟器实例是被哪个工程拉起的。

## 脱离 ZCode 使用

在任意 cmd 里（无需先开 ZCode），以下相对路径以项目根 `VocabApp\` 为当前目录：

```bat
set SDK=%ANDROID_HOME%
"%SDK%\emulator\emulator.exe" -list-avds
start "" "%SDK%\emulator\emulator.exe" -avd vocab35
"%SDK%\platform-tools\adb.exe" devices
"%SDK%\platform-tools\adb.exe" install -r mobile\android\app\build\outputs\apk\debug\app-debug.apk
```
"%SDK%\platform-tools\adb.exe" logcat -s Capacitor:V CapacitorNodeJS:V
"%SDK%\platform-tools\adb.exe" -s emulator-5554 emu kill
```

关闭模拟器用最后那条 `adb emu kill`，模拟器程序本身没有 `-quit` 选项（`-help` 里只有 `-quit-after-boot <timeout>`，用途不同）。

2026-11-20 起 `ANDROID_HOME`、`ANDROID_SDK_ROOT`、`ANDROID_AVD_HOME` 已在用户态设置（分别指向 D 盘的 SDK 与 AVD）；`platform-tools` 与 `emulator` 仍不在 `PATH` 上，命令行操作可继续拼全路径。Gradle 只认 `android/local.properties` 的 `sdk.dir`。需要重新设置时：

```powershell
$sdk = 'D:\Android\Sdk'
[Environment]::SetEnvironmentVariable('ANDROID_HOME', $sdk, 'User')
$adds = @("$sdk\platform-tools", "$sdk\emulator", "$sdk\cmdline-tools\latest\bin")
$cur  = [Environment]::GetEnvironmentVariable('Path', 'User')
$new  = (@($cur.Split(';') | Where-Object { $_ }) + ($adds | Where-Object { $cur -notlike "*$_*" })) -join ';'
[Environment]::SetEnvironmentVariable('Path', $new, 'User')
```

不要用 `setx /M PATH "%PATH%;..."` 这种写法：`%PATH%` 展开的是当前进程的合并路径，回写会把系统段与用户段搅在一起，且 `setx` 在 1024 字符处截断，PATH 会被写坏。上面这段只读用户段、幂等追加，改完重开终端生效。

## 各组件的依赖关系

删减前先看这一节，SDK 里各件服务于不同目的，体积从大到小大致是 ndk、system-images、emulator、build-tools、cmdline-tools、platforms、platform-tools。

跑模拟器只需要四件：`emulator/`、`system-images/android-35/default/x86_64/`、`platform-tools/`、以及 `~/.android/avd/vocab35.avd`。

`ndk/` 是构建依赖，不能按「模拟器用不上」来处理。`mobile` 走 capacitor-nodejs，其 `node_modules/capacitor-nodejs/android/build.gradle` 用 `externalNativeBuild` 为 `armeabi-v7a`、`arm64-v8a`、`x86_64` 三个 ABI 交叉编译 `libnode.so`，产物落在 `android/app/build/intermediates/merged_native_libs/.../out/lib/`，实测三个目录都在。x86_64 那份是这台 AVD 能跑起来的前提；只留 arm 两件的 APK 在这台模拟器上装不了。NDK 版本没有在项目源码里显式声明（由 AGP 的默认版本决定），本机装了 `27.0.12077973` 与 `28.2.13676358` 两份，属于构建过程自动拉取的结果。

`platforms/` 目前只有 `android-36`，与这台 AVD（android-35）无关，它是给 Gradle 编译用的 compileSdk；两者版本不一致是正常状态。`build-tools/`、`cmake/` 同样服务于编译链路。

重新测量各件体积：

```bash
du -sh "$ANDROID_HOME"/* "$ANDROID_AVD_HOME/vocab35.avd"
```

## 已知坑

`config.ini` 里运行期间会看到 `disk.dataPartition.path = <temp>`，属于模拟器自己的记账写法。实际路径写在同目录 `hardware-qemu.ini`，形如 `...\vocab35.avd\userdata-qemu.img`。按 `config.ini` 那行去判断数据是否落盘会得出错误结论。

`hardware-qemu.ini.lock`、`multiinstance.lock` 存在即说明该 AVD 已被占用，此时再起第二个实例会失败或触发共享提示。需要确认占用方，看进程里 `emulator.exe` 与 `qemu-system-x86_64.exe` 的命令行。

`userdata-qemu.img.qcow2` 是覆盖层（`userdata.useQcow2 = true`）。模拟器镜像本身只读，所有写入进 qcow2；把它删掉等于恢复出厂，App 数据一并丢失。

JDK 不在 `PATH` 上，本机那份是 Eclipse Adoptium Temurin `21.0.12.1+1`，位于 `%USERPROFILE%\.jdks\jdk-21.0.12.1+1`。命令行跑 `gradlew.bat` 前先 `$env:JAVA_HOME = "$env:USERPROFILE\.jdks\jdk-21.0.12.1+1"`，否则会报找不到 Java。

## 版本指纹

emulator version 37.2.12.0（build_id 16428233），QEMU 报告版本 `2`，AVD target `android-35`，系统镜像 tag `default` / x86_64，sdkmanager 工具版本 19.0。

本机 SDK 已装组件清单（2026-10-02 实测，重建环境时按这份对齐）：

| 组件 | 已装版本 |
|---|---|
| cmdline-tools | latest |
| platform-tools | 随 SDK |
| emulator | 37.2.12.0 |
| platforms | android-36 |
| build-tools | 35.0.0、36.0.0 |
| cmake | 3.22.1、3.31.1 |
| ndk | 27.0.12077973、28.2.13676358 |
| system-images | android-35 / default / x86_64 |

核对命令：

```bat
"%ANDROID_HOME%\emulator\emulator.exe" -version
```

`sdkmanager --list_installed` 能给更全的列表，但它要先有 Java，见下节。

## 若要在新机器上重建

`sdkmanager.bat` 与 `avdmanager.bat` 自身要 Java，而本机 Java 既不在 `PATH` 也没有 `JAVA_HOME`，所以先补上再执行：

```powershell
$env:JAVA_HOME = (Get-ChildItem "$env:USERPROFILE\.jdks" -Directory | Select-Object -First 1).FullName
$env:Path = "$env:JAVA_HOME\bin;$env:Path"

$sdk = 'D:\Android\Sdk'
"$sdk\cmdline-tools\latest\bin\sdkmanager.bat" "cmdline-tools;latest" "platform-tools" "emulator" "platforms;android-36" "build-tools;36.0.0" "system-images;android-35;default;x86_64" "ndk;27.0.12077973" "cmake;3.22.1"
"$sdk\cmdline-tools\latest\bin\sdkmanager.bat" --licenses
"$sdk\cmdline-tools\latest\bin\avdmanager.bat" create avd -n vocab35 -k "system-images;android-35;default;x86_64" -d pixel_6
```

只跑模拟器不编 APK 的话，中间那条 `sdkmanager` 保留 `platform-tools`、`emulator`、`system-images;android-35;default;x86_64` 三项就够。要跑 `cap sync android` 与 `gradlew assembleDebug`，则 `cmdline-tools`、`platforms`、`build-tools`、`ndk`、`cmake` 都得在，版本对齐上面「版本指纹」里的清单。

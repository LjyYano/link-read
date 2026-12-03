# 构建与发布 LinkRead for Windows

Windows 使用 NSIS `.exe` 安装包，支持 x64 和 ARM64。LinkRead 为当前用户安装，无需为应用安装授予管理员权限。安装包提供简体中文和英文选择。若系统缺少 WebView2，安装程序联网下载 Microsoft 的引导程序。

## 本地环境

- Windows x64 或 ARM64，并安装与目标架构一致的 Python 3.12 和 Rust MSVC 工具链。
- Visual Studio C++ Build Tools，选中「使用 C++ 的桌面开发」及 Windows SDK。构建 ARM64 时安装 MSVC ARM64 构建工具。
- Microsoft Edge WebView2 Runtime、Node.js 22.12+ 和 7-Zip。发布脚本使用 `7z.exe` 解包核验 NSIS 文件，可通过 `PATH` 或默认的 `Program Files\7-Zip` 目录找到它。

在仓库根目录的 PowerShell 执行以下命令。

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -e '.[youtube,test]' pyinstaller
npm ci --prefix desktop
.\desktop\dev.ps1
```

`dev.ps1` 默认使用 `.venv\Scripts\python.exe`，也接受 `LINKREAD_PYTHON` 指定的解释器绝对路径。脚本在缺少前端依赖时运行 `npm ci`。

## 生成安装包

从能够找到 `cargo`、`npm` 和 `node` 的 Windows PowerShell 运行以下命令。

```powershell
.\.venv\Scripts\python.exe desktop\scripts\release_win.py --arch x64
```

ARM64 环境使用 `--arch arm64`。省略时采用本机架构。设置发布版本时以 `desktop/src-tauri/tauri.conf.json` 为准。脚本将安装包复制到 `desktop/build/release/windows/<架构>/unsigned/LinkRead-windows-<架构>-setup.exe`。它解包检查应用和 sidecar 的 PE 架构、依赖许可清单及 sidecar 的资料库响应。该检查在 Windows 上执行。完整使用验收还需要在干净的 Windows 上安装，确认应用能启动、读入本地字幕和打开阅读页，并验证卸载与已安装版本上的升级。

## Authenticode 与自动更新

如需为安装包添加 Authenticode 签名，在装有代码签名证书的 Windows SDK 开发者终端传入 `--authenticode`。脚本用 `signtool` 从证书存储选择证书，以 SHA-256 签名和加盖时间戳，再执行验签。云签名等自定义流程可设置 `LINKREAD_WIN_SIGN_COMMAND` 为可信的 Windows 程序及参数。脚本把安装包绝对路径作为最后一个参数传递。命令应在签名和验签成功后返回零，通过环境或签名服务获取凭据。

要发出能被应用自动验证的更新，沿用 [macOS 发布流程](macos-release.md) 生成的 Tauri 签名密钥。`TAURI_SIGNING_PRIVATE_KEY` 可以是私钥文件的绝对路径或私钥内容。有密码时在本机安全设置 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。

```powershell
$env:TAURI_SIGNING_PRIVATE_KEY = 'C:\secure\linkread.key'
.\.venv\Scripts\python.exe desktop\scripts\release_win.py --sign-updater `
  --public-key C:\secure\linkread.key.pub --notes-file release-notes.txt
```

脚本内置公钥和更新清单地址。启用 Authenticode 时，先为安装包添加 Authenticode 签名，再生成覆盖最终 `.exe` 的 Tauri 更新签名。签名构建写入 `desktop/build/release/windows/<架构>/signed/`，包括安装包、`.exe.sig` 和 `latest.json`。`--notes` 也可直接传入版本说明。`--feed` 设置安装后长期使用的 HTTPS 更新清单地址，`--assets-base` 设置当前版本附件的 HTTPS 下载目录。默认使用项目的 GitHub Releases。

macOS 和 Windows 使用同一个更新地址时，通过 `--merge-manifest` 合并相同版本的清单。

```powershell
.\.venv\Scripts\python.exe desktop\scripts\release_win.py --arch arm64 --sign-updater `
  --public-key C:\secure\linkread.key.pub --merge-manifest C:\releases\latest.json
```

Windows 条目为 `windows-x86_64` 或 `windows-aarch64`。合并会保留现有 macOS 与其他架构条目，已有版本说明可以通过 `--notes` 或 `--notes-file` 更新。把清单所列的附件和最终 `latest.json` 上传到同一个发布版本。更新验收需从内置相同公钥和清单地址的旧版 Windows 安装，确认新版能够下载、验签与升级，并能读回原资料库。

## 手动 GitHub Actions 构建

在仓库的 **Actions → Build Windows installer → Run workflow** 选择架构。x64 在 `windows-latest` 上构建，ARM64 在 `windows-11-arm` 上使用原生 ARM64 Python。`run_tests` 默认开启，Python、Rust 和前端测试通过后才会打包。将该选项关闭可直接打包。安装包解包验证成功后，工作流上传 `.exe`、许可清单及已生成的签名和更新清单。下载运行页面的同架构构建产物继续验收。

如需输出更新签名附件，在仓库 Actions secrets 中设置 `TAURI_UPDATER_PUBLIC_KEY` 和 `TAURI_SIGNING_PRIVATE_KEY` 的完整内容。有密码时同时设置 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`。两个密钥均可用时，工作流启用 Tauri 更新签名，否则构建本地测试安装包。该工作流仅接受手动触发。 [GitHub Windows 运行环境](https://docs.github.com/en/actions/reference/runners/github-hosted-runners)

# 快速开始

[返回首页](../README.md) · [English](quickstart.en.md) · [三个例子](examples.md)

1. 在**全新目录**解压源码，用已安装的 Node.js 24.x 和 npm。早期 V4 公开提交的跨平台构建记录不代表本 R3 候选已在这些环境验收。用有匹配平台缓存的隔离目录执行下列离线命令：

   ```powershell
   npm.cmd ci --offline --ignore-scripts --no-audit --no-fund
   npm.cmd run build
   npm.cmd run typecheck
   npm.cmd test
   ```

   没有缓存的干净环境，可在你明确允许联网时把第一行的 Windows 命令改成：`npm.cmd ci --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org/`。它只从 npm 官方公共源取得锁定的依赖、禁用安装脚本。不随源码附带运行时或缓存。其他三条命令无需联网。在 Debian 用 `npm` 代替 `npm.cmd`。

2. 打开完整工作台。只在新解压的开发副本、没有继承其他 DataPilot 配置、没有供应商密钥的环境执行。确认不存在指向旧数据的 DATAPILOT 配置或环境变量。下面为本次练习创建单独数据位置；它会写入本机文件型 SQLite，不是在网页上远程上传：

   ```powershell
   $env:DATAPILOT_DATA_ROOT = Join-Path (Get-Location) ('release-preview-data/' + [guid]::NewGuid())
   $env:DATAPILOT_DB_FILE = Join-Path $env:DATAPILOT_DATA_ROOT 'db/datapilot.db'
   $env:DATAPILOT_HOST = '127.0.0.1'
   $env:DATAPILOT_PORT = '8787'
   $env:DATAPILOT_ALLOW_NON_LOOPBACK = 'false'
   npm.cmd start
   ```

   浏览器打开 **http://127.0.0.1:8787/**。端口占用改用另一空闲高端口，不要停止陌生进程。用 Ctrl+C 退出；不必删任何数据。此方式仅个人本机试验，不开公网或共享服务。当前阶段的主要浏览器验收用实际应用与合成内存库，不能据此宣称跨设备安装、真模型或生产数据通过。

3. 界面首页可点「体验课堂示例」，也可用「导入表格」开启自己的合成项目。查看第二个例子使用两张模拟名单。普通构建不写交付目录。单文件实验室另用 `npm.cmd run export:studio` 在新副本生成，和完整工作台不是一回事；不自动批准它或 Windows 运行包公开再发行。

独立 Debian 构建不代表所有 Linux 或 macOS 版本已验；第二台 Windows 仍未验证。若 Windows 标准 Node 安装没有生成 npm.cmd，请先核对 npm 安装，不改系统权限或运行来历不明的命令。
R3 回归：构建后运行 `npm run verify:startup`。浏览器回归需要已有 Chrome/Chromium；可设置 `DP_CHROME` 指向本机可执行文件，再运行 `npm run test:e2e`。只使用自动创建的合成工作区，不需要 API 密钥。

请用全新项目和数据目录演练。已封存的 SQL 迁移和合成材料要保持原字节，不要批量换行；不要直接用先前公开预览版的数据库试这次源码。

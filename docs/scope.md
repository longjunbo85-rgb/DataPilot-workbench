# 版本范围 / Scope

[中文首页](../README.md) · [English](../README.en.md) · [快速开始](quickstart.md)

- 完整本机 Web 源码包括单表、双表、合并、统计、依据、查询与专业入口，以及可从仓库本身复现的合成例子。专业练习的程序判分与 A08 固定合成金额快照是运行输入；不是参与者盲测题或主持答案。A08 有源码生成器，运行 `node scripts/a08-oracle.mjs --check` 与 `node scripts/generate-a08-fixtures.mjs --check` 可对照已封的合成字节。连接彩排仍是内置数据，不等于已验真实 MySQL。
- 不包括原工作区、课程真实数据、第三方依赖字节/运行时、旧发行物、独立验收者材料与本地路径；支持本机启动，不是网络共享设计。包私有标志继续防止 npm 误发。
- 当前公开的是 RC 源码预览，不是正式 1.0 或安装包。正式版的独立用户试用、独立审核与性能验收另计；不承诺所有设备的兼容性或正式 SLA。第二台 Windows 未验。
- Includes local workflows and their reproducible synthetic inputs. No runtime, historical deliveries, real datasets, blind-test material, or model keys. Loopback only. The public RC source snapshot is not a formal release, a public installer, an independent user trial, or a production benchmark. A successful build does not prove support on all operating systems.
- 以前公开候选的上游声明见[出处与原始声明](../THIRD-PARTY-NOTICES.md)。本轮只公开源码，不附编译浏览器文件。

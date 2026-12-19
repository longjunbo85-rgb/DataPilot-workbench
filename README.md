# 数智清源 DataPilot Studio

[English](README.en.md) · [快速开始](docs/quickstart.md) · [合成样例](docs/examples.md) · [贡献](CONTRIBUTING.md) · [安全报告](SECURITY.md)

**V5 第三轮（R3）源码预览候选。** 这是本地数据工作台，不是正式 1.0 或可分发的安装包。内部兼容标识为 1.0.0-rc.1，SQLite schema v23。

- 学习模式：先预览再导入 CSV 或 Excel。从筛选、分组和独立统计回查原表与来源版本；把结果写进知识笔记、流程图和报告。
- 专业模式：保留同一项目和版本上下文，使用数据接入、清洗、SQL、指标核验、签认与合成 A07/A08 练习。专业签认不会因为学习笔记已保存而自动完成。
- 已定稿报告固定在当时的来源版本。课堂样例 A1 含 48 条测评、12 名虚构学生、总体均分 79.94；追加 A2 后共 49 条、均分 80.35，旧定稿不变。

仓库仅含自有源码、依赖锁定清单、合成数据和必要测试，不包含 Windows 运行包、编译产物、真实业务数据或历史密钥。请在新目录中用本机环回地址运行，不连接真实业务库，也不拿真实学生数据做体验。

[源码入口及测试](docs/quickstart.md) · [样例 A/B/C](examples/r3-delivery/样例读我.md) · [早期公开版本](https://github.com/longjunbo85-rgb/DataPilot-workbench/tree/2c5d9d1a2af963bee4770772231c3660d0a25f09)

项目自有源码按 [MIT](LICENSE) 授权，署名 longjunbo85-rgb；第三方软件保留各自条款，见[第三方声明](THIRD-PARTY-NOTICES.md)。

# 源码预览与发行预检 / Source preview and release checklist

[中文首页](../README.md) · [English home](../README.en.md) · [反馈与贡献 / Feedback](../CONTRIBUTING.md)

## 当前结果 / What is available

- **已公开的范围：** 初始公开固定提交 [760c529](https://github.com/longjunbo85-rgb/DataPilot-workbench/commit/760c529495d926ecb55a176a6f48ec20b46378b2) 的 MIT 项目源码及保留独立许可的第三方声明。下载请选择[固定提交源码 ZIP](https://codeload.github.com/longjunbo85-rgb/DataPilot-workbench/zip/760c529495d926ecb55a176a6f48ec20b46378b2)，不要用会变化的主分支归档冒充固定快照。
- **未公开的范围：** 编译产物、免安装包、正式 1.0、真人试用材料。第三方说明、运行组件分发权和正式验收需另外审查。不要添加虚假 CI 徽章，不把未运行的 CI、独立 Windows、正式性能、真实模型或业务连接标为通过。
- **下载怎么核对：** 首先核对提交 SHA 和解压后的 `SOURCE-SHA256SUMS.txt`。GitHub 源码 ZIP 容器的摘要与同内容的内部压缩包不同；归档工具版本也能改变 ZIP 字节，因此内容身份以固定 Git 树和逐文件摘要为准。初始公开提交中的清单覆盖 608 个内容文件（另有清单本身）；后续文档和示例更新维护其所在提交的内容清单。运行包如果将来发布，必须另有对应版本摘要和启动、回退证据。
- **回退：** 旧项目原样保留。对源码回退请在新目录重解压固定提交，只用演示数据；旧版程序不打开已经升级且未验证兼容的业务库。若某个公开预览有严重错误，优先停止推荐该版本并由维护者决定发布新修复，不替换原下载证据。

- **Public now:** MIT project source, initially published at pinned commit [760c529](https://github.com/longjunbo85-rgb/DataPilot-workbench/commit/760c529495d926ecb55a176a6f48ec20b46378b2), with separate third-party notices. Use the [ZIP for this commit](https://codeload.github.com/longjunbo85-rgb/DataPilot-workbench/zip/760c529495d926ecb55a176a6f48ec20b46378b2), not a moving branch archive.
- **Not public:** build outputs, a portable installer, stable 1.0, and user-trial material. Redistribution, third-party notices, and formal sign-off require separate review. Do not show green CI badges for unrun jobs or claim independent Windows, reference performance, a real model or a real data source has passed.
- **Verify the download:** check the commit and `SOURCE-SHA256SUMS.txt` (608 payload files in the initial public snapshot). ZIP container checksums can differ even with identical contents; pin the Git tree and verify content checksums. Any future executable package needs its own digest, startup evidence and rollback plan.
- **Roll back:** extract the pinned source to a new folder and use synthetic data. Do not open an upgraded database with an older version unless compatibility was verified separately. Preserve artifacts and evidence; the maintainer can pause recommendations and publish a corrected version separately.

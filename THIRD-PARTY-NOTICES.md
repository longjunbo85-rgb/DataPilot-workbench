# 第三方声明 / Third-party notices

**R3 范围 / Scope:** 本候选只提供自有源码与 npm 锁定依赖引用，不提供浏览器编译文件或第三方依赖副本。以下保留先前公开版本的原始来源审查记录和声明，不用来证明新构建的再分发权利。React Router 相关 ISC 元数据与随附 MIT 样式正文不能被解释为双许可。请勿将本候选的本地构建作为预先审查过的发行包转发。

This candidate distributes project source and npm lockfile references only, not compiled browser assets or third-party dependency copies. The historical source attributions below are preserved for context. Conflicting license metadata is not dual licensing or clearance to redistribute a new binary build.


本文件适用于这份源码候选按锁文件构建的数据工作台网页。随源码还提供相应上游[声明原文](THIRD-PARTY-NOTICES.txt)。这些声明不授予 DataPilot 源码许可，不表示私有候选已获公开或分发授权。

This is the attribution record for the browser output built from this source candidate and its lockfile. The companion [original notices](THIRD-PARTY-NOTICES.txt) preserve the source terms. Neither file grants a license to DataPilot or authorizes publication.

| 浏览器中保留的代码 / Retained code | 来源 / Origin |
|---|---|
| React 19.3.1、React DOM 19.3.1、Scheduler 0.28.0 | 锁定 npm 包，MIT；以对应包的原始 LICENSE 为准。 |
| React Router 7.18.7 | 锁定 npm 包，MIT。入口使用 React Router 实现；未检测到 React Router DOM 自己有映射的独立运行片段。单独打包依赖时，两者并不因此视为同一个包。 |
| React Router 内嵌的 turbo-stream 2.4.1 派生片段 / Router-vendored code | 只确认一条初始化表达式留在最终 JS，附整个对应原始声明保留 devalue 贡献者署名。上游 npm 元数据写 ISC，但同版本已发布包中的 LICENSE 与固定上游提交正文一致，正文为 MIT 样式。不能解释为双许可或任选；单独对外分发编译产物前，须核定该差异。 |
| Vite 8.4.2／Rolldown 1.4.0 注入的预载和模块助手 / generated browser helpers | 使用对应版本的上游核心声明（MIT）。只注明实际输出中存在的小段逻辑；未将两种工具的 npm 包或原生编译器视为所交付的浏览器代码。 |

- 审阅版只交源码，不附 Web 编译产物、隐藏源图、`node_modules`、Node、Chrome、开发工具或原生 DLL。按锁文件安装依赖，不等于重新分发这些依赖。
- Node 和服务端 npm 依赖不会因为 Web 静态资产未包含而免审；后续若随包提供 Node、服务端运行依赖或可执行安装器，按准确的版本和实际成员重新核对。不同平台的可选原生依赖没有在本机验证。
- 该前端检查未发现内嵌媒体 data URI、外部加载字体或 CSS 的远端导入。CSS 仍会选择系统字体；单个 SVG 图标和本地帮助、演示页不是新增的第三方分发许可证明。项目图形、素材和贡献的权属由独立审查决定。
- 依赖版本、浏览器产物或打包形态发生变化时重新生成并核对这两份声明；不直接套用旧版、也不用其他库的 MIT 代填缺失或不确定的原文。

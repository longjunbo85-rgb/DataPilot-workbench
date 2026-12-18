# DataPilot A08 专业工程｜合成学习包

仅为本地合成验收。没有业务库、外部接口、密钥、个人身份或真实账款。

## 导入范围
1. 以 manifest.json 为准，从 dimensions 和 facts 目录导入 13 个 CSV，得到 12 张表。
2. fact_g06 的 _part_001of002 和 _part_002of002 必须同批导入，分别对应 2026 年 1 月、2 月；只上传其一是缺片负例。
3. docs/schema.sql、docs/rules.json、docs/mapping.json 覆盖全部表，供离线确认字段、规则和 1:N 关联，不随数据或权限签发。
4. 不要把 docs/source-row-index.csv 导入为业务表。它记录 24 条维类和 6,000 条事实在物理 CSV 的确切坐标（第 1 行为表头）。
5. 每组有 2 个独立编号：A08-Gkk-COUNT（行）、A08-Gkk-AMOUNT（元，原始 CSV 精确到分）。
6. expected.json 来自独立等差数列公式，单位为分；它是验收金标，不是系统执行结果。

编码 UTF-8 无 BOM、LF；业务日期是 Asia/Shanghai 自然日；SHA-256 对原始字节。
生成和校验仅需本地 Node.js，可使用项目 scripts/a08-oracle.mjs 和 scripts/generate-a08-fixtures.mjs；历史文件不会被覆盖。

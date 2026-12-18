# Three local walkthroughs

[中文](README.md)

Start the workbench using the repository quickstart. Create a blank demo project with a local data source. These UTF-8 CSVs are fictional. Select them directly rather than re-saving them in a spreadsheet, which can strip leading zeros. No credentials, models, or external data are needed. These walkthroughs include expected results; they are not blind-test tasks. Chinese labels below are the actual controls.

## 1. Check an equipment booking sheet

1. On Home, choose [rack-bookings.csv](rack-bookings.csv), then **选择目标项目** (Choose project). Select your demo project and local data source, stage the file, review the preview, then **确认并导入** (Confirm import) → **检查刚导入的表** (Check imported table).
2. Set one person per row (**一人一行，编号应唯一**). Choose ID **编号** and required amount **金额**, then **开始检查** (Scan). Expect six rows, one exact-duplicate group, one same-ID conflict group, and one missing amount. The zero on physical line 7 is valid. Open the issue details to see source rows.
3. Preview duplicate removal (**预览去掉重复副本**) and cancel: the original still has six rows. Preview again, acknowledge the scope, click **确认生成新版本** (Create new version) and **检查新版本** (Recheck). Expect five rows, an untouched original, and the conflict and blank amount still open. Selecting the same field for both rules prevents a scan.

## 2. Reconcile a venue roster and check-in log

1. From project assets, import [venue-roster.csv](venue-roster.csv) and [venue-checkin.csv](venue-checkin.csv) separately using **导入数据文件** (Import data files); review before confirming. Then choose **对比两张表** (Compare two tables), with roster on the left and check-in on the right.
2. Use **编号** (ID) for both keys. Compare **站点** (station) with **站点** (station). Leave trimming off. Choose **预览匹配范围** (Preview scope) → **按此范围对比** (Run). Without two different tables and both keys, a comparison cannot run.
3. Expect three equal pairs, one differing pair, one left-only row, and one right-only row. Keep both roster rows and the check-in row for ambiguous ID N18, and leave the blank ID on each side unmatched. The R12 difference points to physical line 4 in both files. Keep IDs 007 and 7 distinct. No source table is changed.

## 3. Independently verify a contract total

1. From Home open **看一个核对例子** (See an example); leave the built-in synthetic case on June. The intentionally flawed calculation gives CNY 250 against CNY 150 independently verified. **定位差异** (Locate the difference) shows one contract with two original receipts in the synthetic example. Do not remove either receipt.
2. Return, choose **预览修复方案** (Preview fix) → **确认修复并复验** (Confirm and recheck). The result should be CNY 150 in contracts, CNY 50 received, and 33.33%; only how the total is calculated changes.
3. For a build-independent check, from the repository root on Node.js 24, `node examples/verify-contracts/verify.ts` should return exit code 0. Repeat with `--inflated` and expect exit code 1 (a deliberate negative case). The script only uses the built-in synthetic records.

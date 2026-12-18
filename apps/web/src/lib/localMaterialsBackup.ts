/** Keep import, project ZIP and cold-restore wording in agreement.
 * Project ZIP annotations refer to the local document library, not generic project files. */
export const localMaterialsBackup =
  '普通项目 ZIP 默认不带本地文档、手册备注或段落引用。需要迁移时，请用「导出所选资料」明确选择版本和备注。'
  + '受限冷恢复不迁移本地文档库和手册备注。请另存原件。';

export const selectedMaterialsRestore =
  '只将所选内容迁入新项目。原文按版本、行号和 SHA-256 核对，默认作为归档资料，未选原件不替换。不会继承旧授权，也不会执行。';

export const unsupportedMaterials =
  '支持 UTF-8 的 TXT 和 Markdown。PDF、Word 和图片请先转成文本、核对行号，再重新选择。';

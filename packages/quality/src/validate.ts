import type { QualityRuleArgs, QualityRuleKind } from '@datapilot/contracts';
import { compareDecimal, parseDecimal } from '@datapilot/ingest';
import { stableKeyList } from './model.js';

export interface RuleValidation {
  valid: boolean;
  errors: Array<{ path: string; message: string }>;
  normalized: QualityRuleArgs;
}

const FIELD_RULES: QualityRuleKind[] = [
  'not_null',
  'type_check',
  'numeric_range',
  'date_check',
  'text_pattern',
  'regex',
  'enum_values',
  'placeholder_value'
];

const KEY_RULES: QualityRuleKind[] = ['primary_key_missing', 'primary_key_unique', 'conflicting_key'];

/** 规则参数校验集中在一处，避免为每种数据硬编码特殊检测逻辑。 */
export function validateRuleArgs(
  kind: QualityRuleKind,
  raw: QualityRuleArgs
): RuleValidation {
  const errors: Array<{ path: string; message: string }> = [];
  const args: QualityRuleArgs = {
    ...raw,
    fieldKeys: stableKeyList(raw.fieldKeys),
    keyFields: stableKeyList(raw.keyFields)
  };

  if (FIELD_RULES.includes(kind) && (args.fieldKeys?.length ?? 0) === 0) {
    errors.push({ path: 'args.fieldKeys', message: '该规则至少需要映射一个字段' });
  }
  if (KEY_RULES.includes(kind) && (args.keyFields?.length ?? 0) === 0) {
    errors.push({ path: 'args.keyFields', message: '主键类规则必须指定业务主键字段' });
  }

  switch (kind) {
    case 'type_check': {
      if (!args.targetType) {
        errors.push({ path: 'args.targetType', message: '字段类型检测必须指定目标类型' });
      }
      break;
    }
    case 'numeric_range': {
      if (args.min !== undefined && parseDecimal(args.min) === null) {
        errors.push({ path: 'args.min', message: '最小值必须是定点数' });
      }
      if (args.max !== undefined && parseDecimal(args.max) === null) {
        errors.push({ path: 'args.max', message: '最大值必须是定点数' });
      }
      if (args.min !== undefined && args.max !== undefined) {
        if (compareDecimal(args.min, args.max) === 1) {
          errors.push({ path: 'args.min', message: '最小值不能大于最大值' });
        }
      }
      if (args.min === undefined && args.max === undefined && args.allowNegative !== false) {
        errors.push({ path: 'args', message: '数值范围规则至少需要最小值、最大值或禁止负数之一' });
      }
      break;
    }
    case 'text_pattern': {
      if (!args.patternPreset && !args.pattern) {
        errors.push({ path: 'args.pattern', message: '请选择格式预设或提供正则' });
      }
      if (args.pattern) {
        try {
          new RegExp(args.pattern);
        } catch {
          errors.push({ path: 'args.pattern', message: '正则表达式无法编译' });
        }
      }
      break;
    }
    case 'regex': {
      if (!args.pattern) {
        errors.push({ path: 'args.pattern', message: '正则规则必须提供表达式' });
      } else {
        try {
          new RegExp(args.pattern);
        } catch {
          errors.push({ path: 'args.pattern', message: '正则表达式无法编译' });
        }
      }
      break;
    }
    case 'enum_values': {
      if (!args.allowedValues || args.allowedValues.length === 0) {
        errors.push({ path: 'args.allowedValues', message: '枚举规则至少需要一个允许值' });
      }
      break;
    }
    case 'cross_field': {
      if (!args.compare?.left || !args.compare?.op) {
        errors.push({ path: 'args.compare', message: '跨字段规则必须指定左字段与比较操作' });
      }
      if (!args.compare?.rightField && args.compare?.rightValue === undefined) {
        errors.push({ path: 'args.compare', message: '必须指定右字段或右值' });
      }
      break;
    }
    default:
      break;
  }

  return { valid: errors.length === 0, errors, normalized: args };
}

export function scopeForKind(kind: QualityRuleKind): string {
  if (kind === 'cross_field') {
    return 'cross_field';
  }
  if (kind === 'cross_part_duplicate') {
    return 'cross_part';
  }
  if (kind === 'exact_duplicate' || kind === 'primary_key_unique' || kind === 'conflicting_key') {
    return 'table';
  }
  if (kind === 'primary_key_missing') {
    return 'record';
  }
  return 'field';
}

export const PATTERN_PRESETS: Record<string, string> = {
  email: '^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\\.[A-Za-z]{2,}$',
  phone_cn: '^1[3-9]\\d{9}$',
  code: '^[A-Za-z0-9_-]{2,32}$',
  uuid: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
};

'use strict';

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const invalid = message => Object.assign(new Error(message), { statusCode: 400 });

// Field names and defaults follow Pi's settings.json, not the gateway's retry
// or compaction settings. Only explicitly edited fields are written.
const FIELDS = [
  { key: 'compaction.enabled', group: '上下文', label: '自动压缩', type: 'boolean', default: true },
  { key: 'compaction.reserveTokens', group: '上下文', label: '压缩触发余量（tokens）', type: 'integer', default: 16384 },
  { key: 'compaction.keepRecentTokens', group: '上下文', label: '保留近期内容（tokens）', type: 'integer', default: 20000 },
  { key: 'retry.enabled', group: '重试与连接', label: '自动重试', type: 'boolean', default: true },
  { key: 'retry.maxRetries', group: '重试与连接', label: '重试次数', type: 'integer', default: 3 },
  { key: 'retry.baseDelayMs', group: '重试与连接', label: '初始重试间隔（毫秒）', type: 'integer', default: 2000 },
  { key: 'retry.maxAgentDelayMs', group: '重试与连接', label: '最长重试间隔（毫秒）', type: 'integer', default: 60000 },
  { key: 'httpIdleTimeoutMs', group: '重试与连接', label: '连接空闲超时（毫秒，0 为关闭）', type: 'timeout', default: 300000 },
  { key: 'steeringMode', group: '消息队列', label: '中途补充消息', type: 'select', default: 'one-at-a-time',
    options: [['one-at-a-time', '逐条处理'], ['all', '合并处理']] },
  { key: 'followUpMode', group: '消息队列', label: '后续排队消息', type: 'select', default: 'one-at-a-time',
    options: [['one-at-a-time', '逐条处理'], ['all', '合并处理']] },
  { key: 'codemode.mode', group: '工具与技能', label: '工具调用方式', type: 'select', default: 'on',
    options: [['on', '原生工具与 Codemode'], ['only', '仅通过 Codemode']] },
  { key: 'codemode.inlineBudget', group: '工具与技能', label: '内联工具说明预算（tokens）', type: 'integer', default: 3000 },
  { key: 'defaultProjectTrust', group: '工具与技能', label: '项目配置信任', type: 'select', default: 'ask',
    options: [['ask', '询问'], ['always', '始终信任'], ['never', '不加载项目配置']] },
  { key: 'enableSkillCommands', group: '工具与技能', label: '技能命令', type: 'boolean', default: true },
  { key: 'images.autoResize', group: '图片与显示', label: '自动调整图片尺寸', type: 'boolean', default: true },
  { key: 'images.blockImages', group: '图片与显示', label: '阻止发送图片', type: 'boolean', default: false },
  { key: 'hideThinkingBlock', group: '图片与显示', label: '隐藏思考内容', type: 'boolean', default: false },
];

function valueAt(settings, key) {
  return key.split('.').reduce((value, part) => object(value) ? value[part] : undefined, settings);
}

function describeSettings(settings) {
  return FIELDS.map(field => {
    const saved = valueAt(settings, field.key);
    return { ...field, value: saved ?? field.default, inherited: saved === undefined };
  });
}

function applySettings(settings, patch) {
  if (!object(patch)) throw invalid('Agent 设置必须是对象');
  const next = { ...settings };
  for (const [key, value] of Object.entries(patch)) {
    const field = FIELDS.find(item => item.key === key);
    if (!field) throw invalid(`不支持的 Pi 设置：${key}`);
    if (value !== null) {
      const valid = field.type === 'boolean' ? typeof value === 'boolean'
        : field.type === 'select' ? field.options.some(([option]) => option === value)
        : field.type === 'timeout' && value === 'disabled'
          || Number.isSafeInteger(value) && value >= 0;
      if (!valid) throw invalid(`${field.label}的值无效`);
    }
    const parts = key.split('.');
    let target = next;
    for (const part of parts.slice(0, -1)) {
      if (target[part] !== undefined && !object(target[part])) throw invalid(`Pi ${part} 配置必须是对象`);
      target[part] = { ...target[part] };
      target = target[part];
    }
    if (value === null) delete target[parts.at(-1)];
    else target[parts.at(-1)] = value;
  }
  return next;
}

function describeResources(settings) {
  const strings = values => Array.isArray(values) ? values.filter(value => typeof value === 'string') : [];
  return {
    tools: settings.defaultTools === undefined ? ['read', 'bash', 'edit', 'write'] : strings(settings.defaultTools),
    skills: strings(settings.skills),
    extensions: strings(settings.extensions),
    packages: (Array.isArray(settings.packages) ? settings.packages : [])
      .map(item => typeof item === 'string' ? item : item?.source).filter(value => typeof value === 'string'),
  };
}

module.exports = { describeSettings, applySettings, describeResources };

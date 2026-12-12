import type { Locale } from '../i18n'

export type VendorId =
  | 'anthropic'
  | 'openai'
  | 'google'
  | 'deepseek'
  | 'qwen'
  | 'zai'
  | 'moonshot'
  | 'xai'
  | 'mistral'
  | 'bytedance'
  | 'minimax'
  | 'cohere'
  | 'hunyuan'
  | 'xiaomi'
  | 'stepfun'
  | 'meta'
  | 'other'

export interface VendorMeta {
  id: VendorId
  label: string
  color: string
  soft: string
  border: string
}

interface VendorRule {
  meta: VendorMeta
  pattern: RegExp
}

// 仅按模型名前缀归类（对照 config/model-sources.json 的 source_group），不维护具体模型清单。
// 颜色取自应用 prism 色系，供排行表厂商标签固定映射使用。
const VENDOR_RULES: readonly VendorRule[] = [
  {
    pattern: /^claude(?:[-._/\d]|$)/,
    meta: { id: 'anthropic', label: 'Anthropic', color: '#b83512', soft: '#fff1ec', border: '#fbd2c4' },
  },
  {
    pattern: /^(?:gpt|codex|chat)(?:[-._/\d]|$)|^o\d+(?:[-._/]|$)/,
    meta: { id: 'openai', label: 'OpenAI', color: '#067647', soft: '#ecfdf3', border: '#b7f0d0' },
  },
  {
    pattern: /^gemini(?:[-._/\d]|$)/,
    meta: { id: 'google', label: 'Google', color: '#1d4ed8', soft: '#eff6ff', border: '#c3ddfd' },
  },
  {
    pattern: /^deepseek(?:[-._/\d]|$)/,
    meta: { id: 'deepseek', label: 'DeepSeek', color: '#0b6b7a', soft: '#ecfeff', border: '#b8ecf5' },
  },
  {
    pattern: /^qwen(?:[-._/\d]|$)/,
    meta: { id: 'qwen', label: 'Qwen', color: '#6338ca', soft: '#f4f0ff', border: '#ddd2fe' },
  },
  {
    pattern: /^glm(?:[-._/\d]|$)/,
    meta: { id: 'zai', label: 'Z.ai', color: '#1e40af', soft: '#eef2ff', border: '#c7d2fe' },
  },
  {
    pattern: /^kimi(?:[-._/\d]|$)/,
    meta: { id: 'moonshot', label: 'Moonshot', color: '#4338ca', soft: '#eef2ff', border: '#c7d2fe' },
  },
  {
    pattern: /^grok(?:[-._/\d]|$)/,
    meta: { id: 'xai', label: 'xAI', color: '#334155', soft: '#f1f5f9', border: '#cbd5e1' },
  },
  {
    pattern: /^(?:mistral|codestral|devstral|ministral)(?:[-._/\d]|$)/,
    meta: { id: 'mistral', label: 'Mistral', color: '#9a5b08', soft: '#fef6e7', border: '#fde2b2' },
  },
  {
    pattern: /^doubao(?:[-._/\d]|$)/,
    meta: { id: 'bytedance', label: 'ByteDance', color: '#0369a1', soft: '#f0f9ff', border: '#bae6fd' },
  },
  {
    pattern: /^minimax(?:[-._/\d]|$)/,
    meta: { id: 'minimax', label: 'MiniMax', color: '#be185d', soft: '#fdf2f8', border: '#fbcfe8' },
  },
  {
    pattern: /^command(?:[-._/\d]|$)/,
    meta: { id: 'cohere', label: 'Cohere', color: '#0f766e', soft: '#f0fdfa', border: '#99f6e4' },
  },
  {
    pattern: /^(?:hy\d+|hunyuan)(?:[-._/]|$)/,
    meta: { id: 'hunyuan', label: 'Tencent Hunyuan', color: '#0b6b7a', soft: '#ecfeff', border: '#b8ecf5' },
  },
  {
    pattern: /^mimo(?:[-._/\d]|$)/,
    meta: { id: 'xiaomi', label: 'Xiaomi', color: '#c2410c', soft: '#fff7ed', border: '#fed7aa' },
  },
  {
    pattern: /^step(?:[-._/\d]|$)/,
    meta: { id: 'stepfun', label: 'StepFun', color: '#4f46e5', soft: '#eef2ff', border: '#c7d2fe' },
  },
  {
    pattern: /^(?:muse|llama)(?:[-._/\d]|$)/,
    meta: { id: 'meta', label: 'Meta', color: '#1d4ed8', soft: '#eff6ff', border: '#c3ddfd' },
  },
]

const OTHER_VENDOR: VendorMeta = {
  id: 'other',
  label: 'Other',
  color: '#475569',
  soft: '#f1f5f9',
  border: '#cbd5e1',
}

export function classifyModelVendor(modelName: string): VendorMeta {
  const normalized = modelName.trim().toLowerCase()
  if (!normalized) return OTHER_VENDOR
  for (const rule of VENDOR_RULES) {
    if (rule.pattern.test(normalized)) {
      return rule.meta
    }
  }
  return OTHER_VENDOR
}

export function formatVendorLabel(vendor: VendorMeta, locale: Locale): string {
  if (vendor.id === 'other') {
    return locale === 'zh' ? '其他厂商' : 'Other'
  }
  return vendor.label
}

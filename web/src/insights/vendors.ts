import type { Locale } from '../i18n'
import anthropicLogo from './logos/anthropic.svg?no-inline'
import bytedanceLogo from './logos/bytedance-color.svg?no-inline'
import cohereLogo from './logos/cohere-color.svg?no-inline'
import deepseekLogo from './logos/deepseek-color.svg?no-inline'
import googleLogo from './logos/google-color.svg?no-inline'
import hunyuanLogo from './logos/hunyuan-color.svg?no-inline'
import metaLogo from './logos/meta-color.svg?no-inline'
import minimaxLogo from './logos/minimax-color.svg?no-inline'
import mistralLogo from './logos/mistral-color.svg?no-inline'
import moonshotLogo from './logos/moonshot.svg?no-inline'
import openaiLogo from './logos/openai.svg?no-inline'
import otherLogo from './logos/other.svg?no-inline'
import qwenLogo from './logos/qwen-color.svg?no-inline'
import stepfunLogo from './logos/stepfun-color.svg?no-inline'
import xaiLogo from './logos/xai.svg?no-inline'
import xiaomiLogo from './logos/xiaomimimo.svg?no-inline'
import zaiLogo from './logos/zai.svg?no-inline'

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
  logo: string
  monochrome?: boolean
  darkLift?: boolean
}

interface VendorRule {
  meta: VendorMeta
  pattern: RegExp
}

// 仅按模型名前缀归类（对照 config/model-sources.json 的 source_group），不维护具体模型清单。
const VENDOR_RULES: readonly VendorRule[] = [
  {
    pattern: /^claude(?:[-._/\d]|$)/,
    meta: { id: 'anthropic', logo: anthropicLogo, label: 'Anthropic', monochrome: true },
  },
  {
    pattern: /^(?:gpt|codex|chat)(?:[-._/\d]|$)|^o\d+(?:[-._/]|$)/,
    meta: { id: 'openai', logo: openaiLogo, label: 'OpenAI', monochrome: true },
  },
  {
    pattern: /^gemini(?:[-._/\d]|$)/,
    meta: { id: 'google', logo: googleLogo, label: 'Google' },
  },
  {
    pattern: /^deepseek(?:[-._/\d]|$)/,
    meta: { id: 'deepseek', logo: deepseekLogo, label: 'DeepSeek' },
  },
  {
    pattern: /^qwen(?:[-._/\d]|$)/,
    meta: { id: 'qwen', logo: qwenLogo, label: 'Qwen', darkLift: true },
  },
  {
    pattern: /^glm(?:[-._/\d]|$)/,
    meta: { id: 'zai', logo: zaiLogo, label: 'Z.ai', monochrome: true },
  },
  {
    pattern: /^kimi(?:[-._/\d]|$)/,
    meta: { id: 'moonshot', logo: moonshotLogo, label: 'Moonshot', monochrome: true },
  },
  {
    pattern: /^grok(?:[-._/\d]|$)/,
    meta: { id: 'xai', logo: xaiLogo, label: 'xAI', monochrome: true },
  },
  {
    pattern: /^(?:mistral|codestral|devstral|ministral)(?:[-._/\d]|$)/,
    meta: { id: 'mistral', logo: mistralLogo, label: 'Mistral' },
  },
  {
    pattern: /^doubao(?:[-._/\d]|$)/,
    meta: { id: 'bytedance', logo: bytedanceLogo, label: 'ByteDance' },
  },
  {
    pattern: /^minimax(?:[-._/\d]|$)/,
    meta: { id: 'minimax', logo: minimaxLogo, label: 'MiniMax' },
  },
  {
    pattern: /^command(?:[-._/\d]|$)/,
    meta: { id: 'cohere', logo: cohereLogo, label: 'Cohere' },
  },
  {
    pattern: /^(?:hy\d+|hunyuan)(?:[-._/]|$)/,
    meta: { id: 'hunyuan', logo: hunyuanLogo, label: 'Tencent Hunyuan' },
  },
  {
    pattern: /^mimo(?:[-._/\d]|$)/,
    meta: { id: 'xiaomi', logo: xiaomiLogo, label: 'Xiaomi', monochrome: true },
  },
  {
    pattern: /^step(?:[-._/\d]|$)/,
    meta: { id: 'stepfun', logo: stepfunLogo, label: 'StepFun' },
  },
  {
    pattern: /^(?:muse|llama)(?:[-._/\d]|$)/,
    meta: { id: 'meta', logo: metaLogo, label: 'Meta' },
  },
]

const OTHER_VENDOR: VendorMeta = {
  id: 'other',
  label: 'Other',
  logo: otherLogo,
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

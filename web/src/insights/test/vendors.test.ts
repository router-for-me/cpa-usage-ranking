import { describe, expect, it } from 'vitest'
import { classifyModelVendor, formatVendorLabel } from '../vendors'

describe('insights vendor prefix classification', () => {
  it.each([
    ['claude-sample', 'anthropic', 'Anthropic'],
    ['CLAUDE-SAMPLE-2', 'anthropic', 'Anthropic'],
    ['gpt-sample', 'openai', 'OpenAI'],
    ['codex-sample', 'openai', 'OpenAI'],
    ['chat-sample', 'openai', 'OpenAI'],
    ['o9-sample', 'openai', 'OpenAI'],
    ['gemini-sample', 'google', 'Google'],
    ['deepseek-sample', 'deepseek', 'DeepSeek'],
    ['qwen9-sample', 'qwen', 'Qwen'],
    ['glm-sample', 'zai', 'Z.ai'],
    ['kimi-sample', 'moonshot', 'Moonshot'],
    ['grok-sample', 'xai', 'xAI'],
    ['mistral-sample', 'mistral', 'Mistral'],
    ['codestral-sample', 'mistral', 'Mistral'],
    ['devstral-sample', 'mistral', 'Mistral'],
    ['ministral-sample', 'mistral', 'Mistral'],
    ['doubao-sample', 'bytedance', 'ByteDance'],
    ['MiniMax-Sample', 'minimax', 'MiniMax'],
    ['command-sample', 'cohere', 'Cohere'],
    ['hy0', 'hunyuan', 'Tencent Hunyuan'],
    ['hy0-sample', 'hunyuan', 'Tencent Hunyuan'],
    ['mimo-sample', 'xiaomi', 'Xiaomi'],
    ['step-sample', 'stepfun', 'StepFun'],
    ['muse-sample', 'meta', 'Meta'],
  ] as const)('classifies %s as %s (%s)', (modelName, expectedId, expectedLabel) => {
    const vendor = classifyModelVendor(modelName)
    expect(vendor.id).toBe(expectedId)
    expect(vendor.label).toBe(expectedLabel)
    const brand = expectedId === 'xiaomi' ? 'xiaomimimo' : expectedId
    expect(vendor.logo).toMatch(new RegExp(`/${brand}(-color)?\\.svg`))
    expect(vendor.color).toMatch(/^#[0-9a-f]{6}$/i)
    expect(formatVendorLabel(vendor, 'en')).toBe(expectedLabel)
    expect(formatVendorLabel(vendor, 'zh')).toBe(expectedLabel)
  })

  it('falls back to Other for unmatched prefixes and respects prefix boundaries', () => {
    for (const unmatched of ['model-alpha', 'hyper-sample', 'omega-1', 'stepper-1', '']) {
      const vendor = classifyModelVendor(unmatched)
      expect(vendor.id).toBe('other')
      expect(vendor.logo).toContain('/other.svg')
      expect(formatVendorLabel(vendor, 'en')).toBe('Other')
      expect(formatVendorLabel(vendor, 'zh')).toBe('其他厂商')
    }
  })
})

import { describe, expect, it } from 'vitest'
import {
  MODEL_PALETTE,
  OTHER_MODEL_COLOR,
  buildModelColorMap,
  modelColorForRank,
  withAlpha,
} from '../palette'

describe('insights rank color palette', () => {
  it('assigns 10 distinct colors by rank and wraps safely beyond 10', () => {
    expect(MODEL_PALETTE).toHaveLength(10)
    expect(new Set(MODEL_PALETTE).size).toBe(10)
    expect(MODEL_PALETTE).not.toContain(OTHER_MODEL_COLOR)

    const models = Array.from({ length: 12 }, (_, idx) => `model-${idx + 1}`)
    const map = buildModelColorMap(models)
    expect(map.get('model-1')).toBe(MODEL_PALETTE[0])
    expect(map.get('model-10')).toBe(MODEL_PALETTE[9])
    expect(map.get('model-11')).toBe(MODEL_PALETTE[0])
    expect(modelColorForRank(-1)).toBe(MODEL_PALETTE[9])
  })

  it('converts hex colors with clamped alpha', () => {
    expect(withAlpha('#7c3aed', 0.42)).toBe('rgba(124, 58, 237, 0.42)')
    expect(withAlpha('#0f0', 2)).toBe('rgba(0, 255, 0, 1)')
    expect(withAlpha('#000000', -1)).toBe('rgba(0, 0, 0, 0)')
  })
})

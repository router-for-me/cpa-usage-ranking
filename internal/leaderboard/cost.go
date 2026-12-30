package leaderboard

import (
	"fmt"
	"math/big"
	"math/bits"

	"cpa-usage-ranking/internal/models"
	"cpa-usage-ranking/internal/reports"
)

const (
	// 常规目录单价最多 6 位小数；快路径固定 9 位小数（单价单位 USD/10^6 tokens），
	// 使除数 10^(9+4) = 10^13 < MaxUint64，可在无堆分配的 128 位整数内精确完成四舍五入。
	fastPriceScale   = 9
	fastCentsDivisor = uint64(10_000_000_000_000)
)

var (
	big100     = big.NewInt(100)
	costPow10s = func() [29]*big.Int {
		var table [29]*big.Int
		ten := big.NewInt(10)
		cur := big.NewInt(1)
		for i := range table {
			table[i] = new(big.Int).Set(cur)
			cur.Mul(cur, ten)
		}
		return table
	}()
)

// costAmount 保存单个席位四舍五入至 0.01 USD 后的精确美分值；
// valid 为 true 表示该席位至少存在严格大于零的已定价 Token 消耗。
type costAmount struct {
	valid bool
	cents uint64
	big   *big.Int // 超出 uint64 范围的极大金额回退
}

type costTerm struct {
	tokens int64
	rate   models.TokenPrice
}

func (a costAmount) format() string {
	if a.big == nil {
		return fmt.Sprintf("%d.%02d", a.cents/100, a.cents%100)
	}
	q, r := new(big.Int).QuoRem(a.big, big100, new(big.Int))
	return fmt.Sprintf("%s.%02d", q.String(), r.Int64())
}

func cmpCost(a, b costAmount) int {
	if a.big == nil && b.big == nil {
		if a.cents < b.cents {
			return -1
		}
		if a.cents > b.cents {
			return 1
		}
		return 0
	}
	var ab, bb *big.Int
	if a.big != nil {
		ab = a.big
	} else {
		ab = new(big.Int).SetUint64(a.cents)
	}
	if b.big != nil {
		bb = b.big
	} else {
		bb = new(big.Int).SetUint64(b.cents)
	}
	return ab.Cmp(bb)
}

// midpointCost 计算两个已舍入美分值的精确中点（half-up），用于全榜偶数条目的中位数摘要。
func midpointCost(a, b costAmount) string {
	if a.big == nil && b.big == nil {
		lo, hi := a.cents, b.cents
		if lo > hi {
			lo, hi = hi, lo
		}
		diff := hi - lo
		mid := lo + diff/2 + (diff & 1)
		return costAmount{valid: true, cents: mid}.format()
	}
	var ab, bb *big.Int
	if a.big != nil {
		ab = new(big.Int).Set(a.big)
	} else {
		ab = new(big.Int).SetUint64(a.cents)
	}
	if b.big != nil {
		bb = new(big.Int).Set(b.big)
	} else {
		bb = new(big.Int).SetUint64(b.cents)
	}
	sum := ab.Add(ab, bb)
	sum.Add(sum, big.NewInt(1))
	sum.Rsh(sum, 1)
	if sum.IsUint64() {
		return costAmount{valid: true, cents: sum.Uint64()}.format()
	}
	return costAmount{valid: true, big: sum}.format()
}

func costTerms(m reports.Metrics, meta models.PricingMeta) [4]costTerm {
	inp := max(int64(0), m.InputTokens)
	out := max(int64(0), m.OutputTokens)
	cr := clampInt64(m.CacheReadTokens, 0, inp)
	cw := clampInt64(m.CacheWriteTokens, 0, inp-cr)
	uncachedInp := inp - cr - cw
	return [4]costTerm{
		{tokens: uncachedInp, rate: meta.Input},
		{tokens: cr, rate: meta.CacheRead},
		{tokens: cw, rate: meta.CacheWrite},
		{tokens: out, rate: meta.Output},
	}
}

// ExactCost 保存按 USD / 1,000,000 tokens 计算的未舍入定点费用，支持精确累加后再四舍五入至 0.01 USD。
// 快路径以 10^-(6+fastPriceScale) USD 为单位保存在 128 位无符号整数中；超精度或超范围时切换至 big.Int。
// bigVal 采用不可变值语义：每次 big.Int 路径的 Add 均生成新实例，不会改写快照中共享的只读值。
type ExactCost struct {
	positive bool
	lo, hi   uint64
	useBig   bool
	bigScale uint8
	bigVal   *big.Int
}

// IsPositive 报告该费用是否累加过严格大于零的已定价消耗。
func (c ExactCost) IsPositive() bool { return c.positive }

// Add 将另一笔未舍入费用精确累加到当前值。
func (c *ExactCost) Add(other ExactCost) {
	if other.positive {
		c.positive = true
	}
	if !c.useBig && !other.useBig {
		if other.lo == 0 && other.hi == 0 {
			return
		}
		newLo, carry := bits.Add64(c.lo, other.lo, 0)
		newHi, overflow := bits.Add64(c.hi, other.hi, carry)
		if overflow == 0 {
			c.lo, c.hi = newLo, newHi
			return
		}
	}
	scale := max(c.scale(), other.scale())
	sum := c.toBigScaled(scale)
	sum.Add(sum, other.toBigScaled(scale))
	c.useBig = true
	c.bigScale = scale
	c.bigVal = sum
	c.lo, c.hi = 0, 0
}

// Cmp 按未舍入的精确数值比较两笔费用，返回 -1 / 0 / 1。
func (c ExactCost) Cmp(other ExactCost) int {
	if !c.useBig && !other.useBig {
		if c.hi < other.hi {
			return -1
		}
		if c.hi > other.hi {
			return 1
		}
		if c.lo < other.lo {
			return -1
		}
		if c.lo > other.lo {
			return 1
		}
		return 0
	}
	scale := max(c.scale(), other.scale())
	return c.toBigScaled(scale).Cmp(other.toBigScaled(scale))
}

// FormatUSD 将未舍入费用按四舍五入半入（half-up）格式化为两位小数美元字符串（如 "12.34"）。
func (c ExactCost) FormatUSD() string {
	cents, bigCents := c.roundCents()
	return costAmount{valid: true, cents: cents, big: bigCents}.format()
}

func (c ExactCost) scale() uint8 {
	if c.useBig {
		return c.bigScale
	}
	return fastPriceScale
}

func (c ExactCost) toBigScaled(targetScale uint8) *big.Int {
	var v *big.Int
	curScale := uint8(fastPriceScale)
	if c.useBig {
		curScale = c.bigScale
		if c.bigVal != nil {
			v = new(big.Int).Set(c.bigVal)
		} else {
			v = new(big.Int)
		}
	} else {
		v = u128ToBig(c.hi, c.lo)
	}
	if diff := int(targetScale) - int(curScale); diff > 0 {
		v.Mul(v, pow10BigCost(diff))
	}
	return v
}

func (c ExactCost) roundCents() (uint64, *big.Int) {
	if !c.useBig {
		roundedLo, carry := bits.Add64(c.lo, fastCentsDivisor/2, 0)
		roundedHi, overflow := bits.Add64(c.hi, 0, carry)
		if overflow == 0 && roundedHi < fastCentsDivisor {
			cents, _ := bits.Div64(roundedHi, roundedLo, fastCentsDivisor)
			return cents, nil
		}
	}
	scale := c.scale()
	total := c.toBigScaled(scale)
	divisor := pow10BigCost(int(scale) + 4)
	half := new(big.Int).Rsh(divisor, 1)
	total.Add(total, half)
	centsBig := new(big.Int).Quo(total, divisor)
	if centsBig.IsUint64() {
		return centsBig.Uint64(), nil
	}
	return 0, centsBig
}

func u128ToBig(hi, lo uint64) *big.Int {
	if hi == 0 {
		return new(big.Int).SetUint64(lo)
	}
	v := new(big.Int).SetUint64(hi)
	v.Lsh(v, 64)
	v.Or(v, new(big.Int).SetUint64(lo))
	return v
}

// ClampedCacheReadTokens 返回经输入上限钳制后的缓存读 Token 数，与 costTerms 拆分口径一致。
func ClampedCacheReadTokens(m reports.Metrics) int64 {
	inp := max(int64(0), m.InputTokens)
	return clampInt64(m.CacheReadTokens, 0, inp)
}

// MetricsCost 按与 cost 榜完全一致的四项 Token 拆分和回退单价，计算单组指标的未舍入定点费用。
func MetricsCost(m reports.Metrics, meta models.PricingMeta) ExactCost {
	var out ExactCost
	for _, term := range costTerms(m, meta) {
		if term.tokens <= 0 || !term.rate.Valid() {
			continue
		}
		if term.rate.IsPositive() {
			out.positive = true
		}
		if !out.useBig {
			if scaledRate, ok := term.rate.ScaledUint64(fastPriceScale); ok {
				hi, lo := bits.Mul64(uint64(term.tokens), scaledRate)
				newLo, carry := bits.Add64(out.lo, lo, 0)
				newHi, overflow := bits.Add64(out.hi, hi, carry)
				if overflow == 0 {
					out.lo, out.hi = newLo, newHi
					continue
				}
			}
		}
		scale := max(out.scale(), term.rate.Scale())
		total := out.toBigScaled(scale)
		termBig := term.rate.BigScaled(scale)
		if termBig.Sign() > 0 {
			termBig.Mul(termBig, big.NewInt(term.tokens))
			total.Add(total, termBig)
		}
		out.useBig = true
		out.bigScale = scale
		out.bigVal = total
		out.lo, out.hi = 0, 0
	}
	return out
}

// CacheSavingsUSD 按原始目录 default.input 与 default.cache_read 单价计算缓存节省金额（USD / 1,000,000 tokens）。
// 任一单价在原始目录缺失（含 cache_read 回退到 input 的模型）时返回 ("", false)。
func CacheSavingsUSD(cacheReadTokens int64, meta models.PricingMeta) (string, bool) {
	if !meta.Input.Valid() || !meta.ExplicitCacheRead || !meta.CacheRead.Valid() {
		return "", false
	}
	if cacheReadTokens <= 0 {
		return "0.00", true
	}
	scale := max(meta.Input.Scale(), meta.CacheRead.Scale())
	diff := meta.Input.BigScaled(scale)
	diff.Sub(diff, meta.CacheRead.BigScaled(scale))
	if diff.Sign() == 0 {
		return "0.00", true
	}
	negative := diff.Sign() < 0
	if negative {
		diff.Neg(diff)
	}
	diff.Mul(diff, big.NewInt(cacheReadTokens))
	divisor := pow10BigCost(int(scale) + 4)
	half := new(big.Int).Rsh(divisor, 1)
	diff.Add(diff, half)
	centsBig := new(big.Int).Quo(diff, divisor)
	if centsBig.Sign() == 0 {
		return "0.00", true
	}
	q, r := new(big.Int).QuoRem(centsBig, big100, new(big.Int))
	if negative {
		return fmt.Sprintf("-%s.%02d", q.String(), r.Int64()), true
	}
	return fmt.Sprintf("%s.%02d", q.String(), r.Int64()), true
}

func computeSeatCost(rows []rawModelEntry, registry *models.Registry) costAmount {
	var total ExactCost
	for _, entry := range rows {
		if entry.modelID <= 0 {
			continue
		}
		meta, ok := registry.PricingMeta(entry.modelID)
		if !ok {
			continue
		}
		total.Add(MetricsCost(entry.metrics, meta))
	}
	if !total.positive {
		return costAmount{}
	}
	cents, bigCents := total.roundCents()
	return costAmount{valid: true, cents: cents, big: bigCents}
}

func pow10BigCost(exp int) *big.Int {
	if exp < len(costPow10s) {
		return costPow10s[exp]
	}
	return new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(exp)), nil)
}

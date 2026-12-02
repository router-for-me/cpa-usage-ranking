package leaderboard

import (
	"context"
	"fmt"
	"math/big"
	"math/bits"

	"cpa-usage-ranking/internal/models"
	"cpa-usage-ranking/internal/reports"
	"cpa-usage-ranking/internal/statistics"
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

// scoreCost 按当前轮次固定的模型目录 default 参考单价计算每位候选席位的预估总价（USD）。
// 仅对守恒校验通过的 model_id>0 明细行计价；缺价模型、免费模型与 model_id=0 兜底行不伪造费用。
func scoreCost(ctx context.Context, all []*candidate, s statistics.Snapshot, registry *models.Registry) error {
	if len(all) == 0 || !registry.HasPricing() {
		return nil
	}
	for i, c := range all {
		if i&255 == 0 {
			if err := ctx.Err(); err != nil {
				return err
			}
		}
		rows := extractModelRows(c.metrics, s.ModelRows[c.id])
		c.cost = computeSeatCost(rows, registry)
	}
	return nil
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

func computeSeatCost(rows []rawModelEntry, registry *models.Registry) costAmount {
	var accHi, accLo uint64
	hasPositive := false
	useBig := false

	for _, entry := range rows {
		if entry.modelID <= 0 {
			continue
		}
		meta, ok := registry.PricingMeta(entry.modelID)
		if !ok {
			continue
		}
		for _, term := range costTerms(entry.metrics, meta) {
			if term.tokens <= 0 || !term.rate.Valid() {
				continue
			}
			if term.rate.IsPositive() {
				hasPositive = true
			}
			if useBig {
				continue
			}
			scaledRate, ok := term.rate.ScaledUint64(fastPriceScale)
			if !ok {
				useBig = true
				continue
			}
			hi, lo := bits.Mul64(uint64(term.tokens), scaledRate)
			newLo, carry := bits.Add64(accLo, lo, 0)
			newHi, overflow := bits.Add64(accHi, hi, carry)
			if overflow != 0 {
				useBig = true
				continue
			}
			accLo, accHi = newLo, newHi
		}
	}

	if !hasPositive {
		return costAmount{}
	}
	if !useBig {
		roundedLo, carry := bits.Add64(accLo, fastCentsDivisor/2, 0)
		roundedHi, overflow := bits.Add64(accHi, 0, carry)
		if overflow == 0 && roundedHi < fastCentsDivisor {
			cents, _ := bits.Div64(roundedHi, roundedLo, fastCentsDivisor)
			return costAmount{valid: true, cents: cents}
		}
	}
	return computeSeatCostBig(rows, registry)
}

func computeSeatCostBig(rows []rawModelEntry, registry *models.Registry) costAmount {
	var maxScale uint8
	for _, entry := range rows {
		if entry.modelID <= 0 {
			continue
		}
		meta, ok := registry.PricingMeta(entry.modelID)
		if !ok {
			continue
		}
		for _, term := range costTerms(entry.metrics, meta) {
			if term.tokens > 0 && term.rate.Valid() && term.rate.Scale() > maxScale {
				maxScale = term.rate.Scale()
			}
		}
	}

	total := new(big.Int)
	tokBig := new(big.Int)
	for _, entry := range rows {
		if entry.modelID <= 0 {
			continue
		}
		meta, ok := registry.PricingMeta(entry.modelID)
		if !ok {
			continue
		}
		for _, term := range costTerms(entry.metrics, meta) {
			if term.tokens <= 0 || !term.rate.Valid() {
				continue
			}
			scaled := term.rate.BigScaled(maxScale)
			if scaled.Sign() == 0 {
				continue
			}
			tokBig.SetInt64(term.tokens)
			scaled.Mul(scaled, tokBig)
			total.Add(total, scaled)
		}
	}

	divisor := pow10BigCost(int(maxScale) + 4)
	half := new(big.Int).Rsh(divisor, 1)
	total.Add(total, half)
	centsBig := new(big.Int).Quo(total, divisor)
	if centsBig.IsUint64() {
		return costAmount{valid: true, cents: centsBig.Uint64()}
	}
	return costAmount{valid: true, big: centsBig}
}

func pow10BigCost(exp int) *big.Int {
	if exp < len(costPow10s) {
		return costPow10s[exp]
	}
	return new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(exp)), nil)
}

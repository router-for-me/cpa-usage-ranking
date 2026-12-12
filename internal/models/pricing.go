package models

import (
	"crypto/sha256"
	"encoding/binary"
	"math"
	"math/big"
	"strconv"
	"strings"
)

const (
	costCurrency       = "USD"
	costPriceUnit      = "per_million_tokens"
	maxPriceFracDigits = 24
)

var pow10Uint64 = [...]uint64{
	1,
	10,
	100,
	1_000,
	10_000,
	100_000,
	1_000_000,
	10_000_000,
	100_000_000,
	1_000_000_000,
	10_000_000_000,
	100_000_000_000,
	1_000_000_000_000,
	10_000_000_000_000,
	100_000_000_000_000,
	1_000_000_000_000_000,
	10_000_000_000_000_000,
	100_000_000_000_000_000,
	1_000_000_000_000_000_000,
	10_000_000_000_000_000_000,
}

var pow10BigTable = func() [maxPriceFracDigits + 5]*big.Int {
	var table [maxPriceFracDigits + 5]*big.Int
	ten := big.NewInt(10)
	cur := big.NewInt(1)
	for i := range table {
		table[i] = new(big.Int).Set(cur)
		cur.Mul(cur, ten)
	}
	return table
}()

// TokenPrice 表示单个 Token 类别的精确非负参考单价（单位：USD / 1,000,000 tokens）。
// 该类型为只读值语义；未标定价格时 Valid() 返回 false，显式免费（"0"）时 Valid() 返回 true 且 IsPositive() 返回 false。
type TokenPrice struct {
	valid        bool
	scale        uint8
	scaled       uint64
	big          *big.Int // 超出 uint64 范围的极大单价只读备份，禁止外部修改
	tinyPositive bool     // 超出 maxPriceFracDigits 截断后仍存在非零尾数
}

// Valid 报告目录是否提供了该 Token 类别的参考单价（含显式免费 "0"）。
func (p TokenPrice) Valid() bool { return p.valid }

// IsPositive 报告该参考单价是否严格大于零。
func (p TokenPrice) IsPositive() bool {
	if !p.valid {
		return false
	}
	if p.big != nil {
		return p.big.Sign() > 0
	}
	return p.scaled > 0 || p.tinyPositive
}

// Scale 返回去除尾零后的小数位数（不超过 24）。
func (p TokenPrice) Scale() uint8 { return p.scale }

// ScaledUint64 将单价无损缩放为 targetScale 位小数的 uint64 整数；
// 若未定价、需要高于 targetScale 的精度或超出 uint64 范围，则返回 false。
func (p TokenPrice) ScaledUint64(targetScale uint8) (uint64, bool) {
	if !p.valid || p.big != nil || p.scale > targetScale {
		return 0, false
	}
	diff := int(targetScale - p.scale)
	if diff >= len(pow10Uint64) {
		return 0, false
	}
	mult := pow10Uint64[diff]
	if p.scaled > math.MaxUint64/mult {
		return 0, false
	}
	return p.scaled * mult, true
}

// BigScaled 返回按 targetScale 位小数缩放后的新建 *big.Int 副本；调用方不得依赖小于 Scale() 的缩放。
func (p TokenPrice) BigScaled(targetScale uint8) *big.Int {
	if !p.valid || targetScale < p.scale {
		return new(big.Int)
	}
	var out *big.Int
	if p.big != nil {
		out = new(big.Int).Set(p.big)
	} else {
		out = new(big.Int).SetUint64(p.scaled)
	}
	if diff := int(targetScale - p.scale); diff > 0 {
		out.Mul(out, pow10Big(diff))
	}
	return out
}

// String 返回规范化后的十进制字符串表示（未定价返回空串）。
func (p TokenPrice) String() string {
	if !p.valid {
		return ""
	}
	var digits string
	if p.big != nil {
		digits = p.big.String()
	} else {
		digits = strconv.FormatUint(p.scaled, 10)
	}
	if p.scale == 0 {
		return digits
	}
	scale := int(p.scale)
	if len(digits) <= scale {
		return "0." + strings.Repeat("0", scale-len(digits)) + digits
	}
	split := len(digits) - scale
	return digits[:split] + "." + digits[split:]
}

// PricingMeta 保存单个标准模型在总价榜与 Insights 中使用的只读默认参考单价（USD / 1,000,000 tokens）。
// 仅采信目录 default 档位；cache_read / cache_write 缺失时自动回退到同模型 default.input 单价。
// ExplicitCacheRead 保留原始目录 default.cache_read 是否显式提供，供缓存节省区分缺价与回退价。
type PricingMeta struct {
	Input             TokenPrice
	Output            TokenPrice
	CacheRead         TokenPrice
	CacheWrite        TokenPrice
	ExplicitCacheRead bool
}

// HasAny 报告该模型是否至少有一项可用参考单价。
func (m PricingMeta) HasAny() bool {
	return m.Input.valid || m.Output.valid || m.CacheRead.valid || m.CacheWrite.valid
}

func supportsCostPricing(catalog *Catalog) bool {
	if catalog == nil {
		return false
	}
	return asciiLower(catalog.currency) == "usd" && asciiLower(catalog.priceUnit) == "per_million_tokens"
}

func buildPricingMeta(catalog *Catalog, ids map[string]int64) map[int64]PricingMeta {
	if !supportsCostPricing(catalog) {
		return nil
	}
	result := make(map[int64]PricingMeta, len(catalog.models))
	for _, model := range catalog.models {
		id, ok := ids[model.Name]
		if !ok || id <= 0 {
			continue
		}
		price, hasDefault := model.Prices[Default]
		if !hasDefault {
			continue
		}
		var meta PricingMeta
		if price.Input != nil {
			meta.Input = parseTokenPrice(*price.Input)
		}
		if price.Output != nil {
			meta.Output = parseTokenPrice(*price.Output)
		}
		if price.CacheRead != nil {
			meta.CacheRead = parseTokenPrice(*price.CacheRead)
			meta.ExplicitCacheRead = meta.CacheRead.Valid()
		} else {
			meta.CacheRead = meta.Input
		}
		if price.CacheWrite != nil {
			meta.CacheWrite = parseTokenPrice(*price.CacheWrite)
		} else {
			meta.CacheWrite = meta.Input
		}
		if meta.HasAny() {
			result[id] = meta
		}
	}
	return result
}

func parseTokenPrice(raw string) TokenPrice {
	if !decimal(raw) {
		return TokenPrice{}
	}
	intPart, fracPart, hasDot := strings.Cut(raw, ".")
	intPart = strings.TrimLeft(intPart, "0")
	tinyPositive := false
	if hasDot {
		fracPart = strings.TrimRight(fracPart, "0")
		if len(fracPart) > maxPriceFracDigits {
			for i := maxPriceFracDigits; i < len(fracPart); i++ {
				if fracPart[i] != '0' {
					tinyPositive = true
					break
				}
			}
			fracPart = strings.TrimRight(fracPart[:maxPriceFracDigits], "0")
		}
	}
	digits := strings.TrimLeft(intPart+fracPart, "0")
	if digits == "" {
		return TokenPrice{valid: true, tinyPositive: tinyPositive}
	}
	scale := uint8(len(fracPart))
	if v, err := strconv.ParseUint(digits, 10, 64); err == nil {
		return TokenPrice{valid: true, scale: scale, scaled: v, tinyPositive: tinyPositive}
	}
	bi, ok := new(big.Int).SetString(digits, 10)
	if !ok {
		return TokenPrice{}
	}
	return TokenPrice{valid: true, scale: scale, big: bi, tinyPositive: tinyPositive}
}

func pow10Big(exp int) *big.Int {
	if exp < len(pow10BigTable) {
		return pow10BigTable[exp]
	}
	return new(big.Int).Exp(big.NewInt(10), big.NewInt(int64(exp)), nil)
}

// buildRegistryFingerprint 对当前目录的计价单位、规范名、别名与 default 单价生成稳定摘要，
// 供 Insights 快照 ETag 感知目录更新（包括单价、下架或别名变更）。
func buildRegistryFingerprint(catalog *Catalog, ids map[string]int64) [32]byte {
	h := sha256.New()
	writeStr := func(s string) {
		var lenBuf [8]byte
		binary.LittleEndian.PutUint64(lenBuf[:], uint64(len(s)))
		_, _ = h.Write(lenBuf[:])
		_, _ = h.Write([]byte(s))
	}
	writeOpt := func(p *string) {
		if p == nil {
			_, _ = h.Write([]byte{0})
			return
		}
		_, _ = h.Write([]byte{1})
		writeStr(*p)
	}
	if catalog != nil {
		writeStr(catalog.currency)
		writeStr(catalog.priceUnit)
		var buf [8]byte
		binary.LittleEndian.PutUint64(buf[:], uint64(len(catalog.models)))
		_, _ = h.Write(buf[:])
		for _, model := range catalog.models {
			writeStr(model.Name)
			binary.LittleEndian.PutUint64(buf[:], uint64(ids[model.Name]))
			_, _ = h.Write(buf[:])
			binary.LittleEndian.PutUint64(buf[:], uint64(len(model.Aliases)))
			_, _ = h.Write(buf[:])
			for _, alias := range model.Aliases {
				writeStr(alias)
			}
			price, hasDefault := model.Prices[Default]
			if !hasDefault {
				_, _ = h.Write([]byte{0})
			} else {
				_, _ = h.Write([]byte{1})
				writeOpt(price.Input)
				writeOpt(price.Output)
				writeOpt(price.CacheRead)
				writeOpt(price.CacheWrite)
			}
		}
	}
	var out [32]byte
	copy(out[:], h.Sum(nil))
	return out
}

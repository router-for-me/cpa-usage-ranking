package models

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"math"
	"sort"
	"strconv"
)

const (
	freeModelTierFactor = 0.35
	minModelTierFactor  = 0.50
	maxModelTierFactor  = 1.80
)

// ScoringMeta 保存单个标准模型在综合总榜中使用的只读参考属性（温和压缩的模型档位系数与缓存能力标记）。
type ScoringMeta struct {
	TierFactor   float64
	CacheCapable bool
}

// DefaultScoringMeta 返回未知模型、无价模型或未归属聚合行使用的中性评分属性。
func DefaultScoringMeta() ScoringMeta {
	return ScoringMeta{TierFactor: 1.0, CacheCapable: true}
}

// Registry binds only the current validated catalog to its persistent IDs.
// Historical dictionary rows do not make removed names current again.
type Registry struct {
	catalog     *Catalog
	ids         map[string]int64
	scoring     map[int64]ScoringMeta
	pricing     map[int64]PricingMeta
	fingerprint [32]byte
}

type txBeginner interface {
	BeginTx(ctx context.Context, opts *sql.TxOptions) (*sql.Tx, error)
}

// Register atomically registers canonical names and returns their stable IDs.
// All reads and writes in the batch use the same transaction, not the outer
// single-connection writer pool. No aliases or prices are stored in the table.
func Register(ctx context.Context, writer *sql.DB, catalog *Catalog) (*Registry, error) {
	if writer == nil || catalog == nil {
		return nil, errors.New("invalid model registration arguments")
	}
	return register(ctx, writer, catalog)
}

// RegisterConn registers canonical names on an acquired writer connection so
// callers can pair registration with connection-local lock-wait pragmas.
func RegisterConn(ctx context.Context, conn *sql.Conn, catalog *Catalog) (*Registry, error) {
	if conn == nil || catalog == nil {
		return nil, errors.New("invalid model registration arguments")
	}
	return register(ctx, conn, catalog)
}

func register(ctx context.Context, writer txBeginner, catalog *Catalog) (*Registry, error) {
	tx, err := writer.BeginTx(ctx, nil)
	if err != nil {
		return nil, fmt.Errorf("begin model registration: %w", err)
	}
	defer tx.Rollback()
	ids := make(map[string]int64, len(catalog.models))
	for _, model := range catalog.models {
		var id int64
		err := tx.QueryRowContext(ctx, "SELECT id FROM models WHERE model_name = ?", model.Name).Scan(&id)
		if errors.Is(err, sql.ErrNoRows) {
			result, insertErr := tx.ExecContext(ctx, "INSERT INTO models (model_name) VALUES (?)", model.Name)
			if insertErr != nil {
				return nil, fmt.Errorf("register model %q: %w", model.Name, insertErr)
			}
			id, err = result.LastInsertId()
		}
		if err != nil {
			return nil, fmt.Errorf("read model ID for %q: %w", model.Name, err)
		}
		ids[model.Name] = id
	}
	if err := tx.Commit(); err != nil {
		return nil, fmt.Errorf("commit model registration: %w", err)
	}
	return &Registry{
		catalog:     catalog,
		ids:         ids,
		scoring:     buildScoringMeta(catalog, ids),
		pricing:     buildPricingMeta(catalog, ids),
		fingerprint: buildRegistryFingerprint(catalog, ids),
	}, nil
}

// CanonicalID looks up a canonical name in the current catalog only.
func (r *Registry) CanonicalID(name string) (int64, bool) {
	if r == nil {
		return 0, false
	}
	id, ok := r.ids[name]
	return id, ok
}

// ScoringMeta 返回指定模型 ID 的只读评分参考属性；未命中或注册表为空时返回中性默认值。
func (r *Registry) ScoringMeta(id int64) (ScoringMeta, bool) {
	if r == nil || id <= 0 {
		return DefaultScoringMeta(), false
	}
	meta, ok := r.scoring[id]
	if !ok {
		return DefaultScoringMeta(), false
	}
	return meta, true
}

// HasPricing 报告当前注册表是否包含可用于总价榜（USD / per_million_tokens）的参考单价。
func (r *Registry) HasPricing() bool {
	return r != nil && len(r.pricing) > 0
}

// PricingMeta 返回指定模型 ID 的只读默认参考单价；未命中、未定价或目录币种/单位不兼容时返回 false。
func (r *Registry) PricingMeta(id int64) (PricingMeta, bool) {
	if r == nil || id <= 0 {
		return PricingMeta{}, false
	}
	meta, ok := r.pricing[id]
	return meta, ok
}

// Fingerprint 返回当前目录注册表的稳定内容摘要；注册表为空时返回全零摘要。
func (r *Registry) Fingerprint() [32]byte {
	if r == nil {
		return [32]byte{}
	}
	return r.fingerprint
}

func buildScoringMeta(catalog *Catalog, ids map[string]int64) map[int64]ScoringMeta {
	result := make(map[int64]ScoringMeta, len(catalog.models))
	type parsedModel struct {
		id           int64
		logUnit      float64
		hasLogUnit   bool
		hugePrice    bool
		tinyPrice    bool
		explicitFree bool
		cacheCapable bool
	}
	parsed := make([]parsedModel, 0, len(catalog.models))
	logUnits := make([]float64, 0, len(catalog.models))
	for _, model := range catalog.models {
		id, ok := ids[model.Name]
		if !ok || id <= 0 {
			continue
		}
		entry := parsedModel{id: id, cacheCapable: true}
		if price, hasDefault := model.Prices[Default]; hasDefault && price.Input != nil && price.Output != nil {
			entry.cacheCapable = price.CacheRead != nil
			inp, hugeI, okI := parsePrice(*price.Input)
			out, hugeO, okO := parsePrice(*price.Output)
			if okI && okO {
				switch {
				case !hugeI && !hugeO && inp == 0 && out == 0:
					entry.explicitFree = true
				case hugeI || hugeO:
					// huge/overflow 哨兵不参与正常目录中位数排序，避免极端异常价拉偏正常模型中位数。
					entry.hugePrice = true
				default:
					// 先按 0.8*inp + 0.2*out 计算缩放值再加 log(1.25)，避免接近 MaxFloat64 时 inp + 0.25*out 溢出。
					scaled := 0.8*inp + 0.2*out
					if math.IsInf(scaled, 1) {
						entry.hugePrice = true
					} else if scaled == 0 {
						entry.tinyPrice = true
					} else {
						lu := math.Log(scaled) + math.Log(1.25)
						entry.logUnit = lu
						entry.hasLogUnit = true
						logUnits = append(logUnits, lu)
					}
				}
			}
		}
		parsed = append(parsed, entry)
	}
	sort.Float64s(logUnits)
	var medianLog float64
	hasMedian := len(logUnits) > 0
	if n := len(logUnits); n > 0 {
		medianLog = logUnits[n/2]
		if n%2 == 0 {
			lower := logUnits[n/2-1]
			medianLog = lower + (medianLog-lower)/2
		}
	}
	for _, entry := range parsed {
		tier := 1.0
		switch {
		case entry.explicitFree:
			tier = freeModelTierFactor
		case entry.hugePrice:
			tier = maxModelTierFactor
		case entry.tinyPrice:
			tier = minModelTierFactor
		case entry.hasLogUnit && hasMedian:
			tier = math.Exp(0.25 * (entry.logUnit - medianLog))
			if math.IsNaN(tier) {
				tier = 1.0
			} else if tier < minModelTierFactor {
				tier = minModelTierFactor
			} else if tier > maxModelTierFactor {
				tier = maxModelTierFactor
			}
		}
		result[entry.id] = ScoringMeta{TierFactor: tier, CacheCapable: entry.cacheCapable}
	}
	return result
}

func parsePrice(raw string) (value float64, huge bool, ok bool) {
	v, err := strconv.ParseFloat(raw, 64)
	if err != nil {
		if errors.Is(err, strconv.ErrRange) && math.IsInf(v, 1) {
			return 0, true, true
		}
		if errors.Is(err, strconv.ErrRange) && v == 0 {
			return 0, false, true
		}
		return 0, false, false
	}
	if math.IsNaN(v) || v < 0 {
		return 0, false, false
	}
	if math.IsInf(v, 1) {
		return 0, true, true
	}
	return v, false, true
}

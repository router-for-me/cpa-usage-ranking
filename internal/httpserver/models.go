package httpserver

import (
	"bytes"
	"net/http"
	"time"

	"cpa-usage-ranking/internal/models"
	"github.com/gin-gonic/gin"
)

type modelCatalogSource interface {
	Snapshot() models.Snapshot
}

// MountModels 暴露匿名公开模型目录，直接无锁输出当前内存快照，不触盘也不查询 SQLite。
func MountModels(router *gin.Engine, source modelCatalogSource) {
	serve := func(c *gin.Context) {
		setPublicReadCORS(c)
		if source == nil {
			writeError(c, http.StatusServiceUnavailable, "models_unavailable", "Model catalog is not ready")
			return
		}
		snap := source.Snapshot()
		if len(snap.JSON) == 0 {
			writeError(c, http.StatusServiceUnavailable, "models_unavailable", "Model catalog is not ready")
			return
		}
		c.Header("Cache-Control", "no-cache")
		c.Header("Content-Type", "application/json; charset=utf-8")
		c.Header("ETag", snap.ETag)
		http.ServeContent(c.Writer, c.Request, "models.json", time.Time{}, bytes.NewReader(snap.JSON))
	}
	options := func(c *gin.Context) {
		setPublicReadCORS(c)
		c.Status(http.StatusNoContent)
	}
	mountExact(router, http.MethodGet, "/v1/models", serve)
	mountExact(router, http.MethodHead, "/v1/models", serve)
	mountExact(router, http.MethodOptions, "/v1/models", options)
}

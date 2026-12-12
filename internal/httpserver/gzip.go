package httpserver

import (
	"bytes"
	"compress/gzip"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"

	"github.com/gin-gonic/gin"
)

const gzipMinBytes = 1024

var gzipWriterPool = sync.Pool{
	New: func() any {
		return gzip.NewWriter(io.Discard)
	},
}

// gzipResponse 为公开只读 JSON 接口提供可选 gzip 压缩：
// 始终写入 Vary: Accept-Encoding；仅在 GET 请求显式声明接受 gzip（q≠0）且正文达到 1 KiB 时压缩。
func gzipResponse() gin.HandlerFunc {
	return func(c *gin.Context) {
		addVary(c.Writer.Header(), "Accept-Encoding")
		if c.Request.Method != http.MethodGet || !acceptsGzip(c.Request.Header) {
			c.Next()
			return
		}
		orig := c.Writer
		gw := &gzipResponseWriter{
			ResponseWriter: orig,
			status:         http.StatusOK,
			size:           -1,
		}
		c.Writer = gw
		finished := false
		defer func() {
			c.Writer = orig
			if !finished {
				// 下游发生 panic 时不刷出半截缓冲也不补写 gzip 结尾，交给外层恢复中间件处理。
				gw.releaseWriter()
				return
			}
			gw.finish()
		}()
		c.Next()
		finished = true
	}
}

type gzipResponseWriter struct {
	gin.ResponseWriter
	buf       bytes.Buffer
	gz        *gzip.Writer
	status    int
	size      int
	wroteHead bool
	decided   bool
	compress  bool
}

var _ gin.ResponseWriter = (*gzipResponseWriter)(nil)

func (w *gzipResponseWriter) Status() int                       { return w.status }
func (w *gzipResponseWriter) Size() int                         { return w.size }
func (w *gzipResponseWriter) Written() bool                     { return w.size != -1 }
func (w *gzipResponseWriter) Unwrap() http.ResponseWriter       { return w.ResponseWriter }
func (w *gzipResponseWriter) WriteString(s string) (int, error) { return w.Write([]byte(s)) }

func (w *gzipResponseWriter) WriteHeader(code int) {
	if code <= 0 || w.decided || w.buf.Len() > 0 {
		return
	}
	w.status = code
	w.wroteHead = true
}

func (w *gzipResponseWriter) WriteHeaderNow() {
	if !w.decided {
		_ = w.startPassthrough()
	}
	w.ResponseWriter.WriteHeaderNow()
	if w.size < 0 {
		w.size = 0
	}
}

func (w *gzipResponseWriter) Write(data []byte) (int, error) {
	if len(data) == 0 {
		return 0, nil
	}
	if w.size < 0 {
		w.size = 0
	}
	if w.decided {
		if w.compress {
			n, err := w.gz.Write(data)
			w.size += n
			return n, err
		}
		n, err := w.ResponseWriter.Write(data)
		w.size += n
		return n, err
	}
	if !w.canCompress() {
		if err := w.startPassthrough(); err != nil {
			return 0, err
		}
		n, err := w.ResponseWriter.Write(data)
		w.size += n
		return n, err
	}
	if w.buf.Len()+len(data) < gzipMinBytes {
		n, _ := w.buf.Write(data)
		w.size += n
		return n, nil
	}
	return w.startGzip(data)
}

func (w *gzipResponseWriter) Flush() {
	if !w.decided {
		_ = w.startPassthrough()
	} else if w.compress && w.gz != nil {
		_ = w.gz.Flush()
	}
	w.ResponseWriter.Flush()
}

func (w *gzipResponseWriter) canCompress() bool {
	return bodyAllowedForStatus(w.status) && w.ResponseWriter.Header().Get("Content-Encoding") == ""
}

func (w *gzipResponseWriter) startPassthrough() error {
	w.decided = true
	w.compress = false
	if w.wroteHead || w.buf.Len() > 0 {
		w.ResponseWriter.WriteHeader(w.status)
	}
	if w.buf.Len() > 0 {
		_, err := w.ResponseWriter.Write(w.buf.Bytes())
		w.buf.Reset()
		if err != nil {
			return err
		}
	}
	return nil
}

func (w *gzipResponseWriter) startGzip(data []byte) (int, error) {
	w.decided = true
	w.compress = true
	h := w.ResponseWriter.Header()
	// 压缩后体积改变，必须在写出响应头前清除可能已设置的未压缩 Content-Length。
	h.Del("Content-Length")
	if h.Get("Content-Type") == "" {
		sample := w.buf.Bytes()
		if len(sample) == 0 {
			sample = data
		}
		h.Set("Content-Type", http.DetectContentType(sample))
	}
	h.Set("Content-Encoding", "gzip")
	w.ResponseWriter.WriteHeader(w.status)
	gz := gzipWriterPool.Get().(*gzip.Writer)
	gz.Reset(w.ResponseWriter)
	w.gz = gz
	if w.buf.Len() > 0 {
		_, err := gz.Write(w.buf.Bytes())
		w.buf.Reset()
		if err != nil {
			return 0, err
		}
	}
	n, err := gz.Write(data)
	w.size += n
	return n, err
}

func (w *gzipResponseWriter) releaseWriter() {
	if w.gz != nil {
		w.gz.Reset(io.Discard)
		gzipWriterPool.Put(w.gz)
		w.gz = nil
	}
}

func (w *gzipResponseWriter) finish() {
	if w.compress && w.gz != nil {
		_ = w.gz.Close()
		w.releaseWriter()
		return
	}
	if !w.decided {
		_ = w.startPassthrough()
		if w.wroteHead && !w.ResponseWriter.Written() {
			w.ResponseWriter.WriteHeaderNow()
		}
	}
}

func bodyAllowedForStatus(status int) bool {
	return (status < 100 || status >= 200) && status != http.StatusNoContent && status != http.StatusNotModified
}

func addVary(header http.Header, token string) {
	for _, existing := range header.Values("Vary") {
		for _, part := range strings.Split(existing, ",") {
			if strings.EqualFold(strings.TrimSpace(part), token) {
				return
			}
		}
	}
	header.Add("Vary", token)
}

func acceptsGzip(header http.Header) bool {
	sawPositive := false
	for _, raw := range header.Values("Accept-Encoding") {
		for _, item := range strings.Split(raw, ",") {
			parts := strings.Split(item, ";")
			if !strings.EqualFold(strings.TrimSpace(parts[0]), "gzip") {
				continue
			}
			q, ok := parseQuality(parts[1:])
			if !ok {
				continue
			}
			if q == 0 {
				return false
			}
			sawPositive = true
		}
	}
	return sawPositive
}

func parseQuality(params []string) (float64, bool) {
	q := 1.0
	seenQ := false
	for _, param := range params {
		param = strings.TrimSpace(param)
		if param == "" {
			continue
		}
		key, value, ok := strings.Cut(param, "=")
		if !ok || !strings.EqualFold(strings.TrimSpace(key), "q") || seenQ {
			return 0, false
		}
		parsed, ok := parseQValue(value)
		if !ok {
			return 0, false
		}
		q = parsed
		seenQ = true
	}
	return q, true
}

func parseQValue(raw string) (float64, bool) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return 0, false
	}
	dots := 0
	digits := 0
	for i := 0; i < len(s); i++ {
		switch {
		case s[i] >= '0' && s[i] <= '9':
			digits++
		case s[i] == '.':
			dots++
			if dots > 1 {
				return 0, false
			}
		default:
			return 0, false
		}
	}
	if digits == 0 {
		return 0, false
	}
	q, err := strconv.ParseFloat(s, 64)
	if err != nil || q < 0 || q > 1 {
		return 0, false
	}
	return q, true
}

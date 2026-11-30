package reports

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"fmt"
	"time"

	"github.com/mattn/go-sqlite3"

	"cpa-usage-ranking/internal/models"
)

// RegisterModels 在可取消的 SQLite 写锁等待循环内注册模型目录，避免在外部锁竞争时按默认 busy_timeout 阻塞单写队列。
func RegisterModels(ctx context.Context, writer *sql.DB, catalog *models.Catalog) (*models.Registry, error) {
	if writer == nil || catalog == nil {
		return nil, errors.New("invalid model registration arguments")
	}
	var reg *models.Registry
	err := withReportWriter(ctx, writer, func(conn *sql.Conn) error {
		var regErr error
		reg, regErr = models.RegisterConn(ctx, conn, catalog)
		return regErr
	})
	if err != nil {
		return nil, err
	}
	return reg, nil
}

// withReportWriter shares cancellable SQLite lock waiting between report,
// window and settlement writes. Each attempt must finish or roll back its
// transaction before returning.
func withReportWriter(ctx context.Context, writer *sql.DB, apply func(*sql.Conn) error) (resultErr error) {
	conn, err := writer.Conn(ctx)
	if err != nil {
		return fmt.Errorf("acquire report writer: %w", err)
	}
	defer conn.Close()
	var busyTimeout int
	if err := conn.QueryRowContext(ctx, "PRAGMA busy_timeout").Scan(&busyTimeout); err != nil {
		return fmt.Errorf("read sqlite busy timeout: %w", err)
	}
	defer func() {
		// Restore the connection-local setting before returning it to other writers.
		if _, err := conn.ExecContext(context.Background(), fmt.Sprintf("PRAGMA busy_timeout=%d", busyTimeout)); err != nil {
			_ = conn.Raw(func(any) error { return driver.ErrBadConn })
			resultErr = errors.Join(resultErr, fmt.Errorf("restore sqlite busy timeout: %w", err))
		}
	}()
	if _, err := conn.ExecContext(ctx, "PRAGMA busy_timeout=0"); err != nil {
		return fmt.Errorf("set sqlite busy timeout: %w", err)
	}
	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		err := apply(conn)
		if errors.Is(err, ErrWindowAdvance) {
			continue
		}
		var sqliteErr sqlite3.Error
		if errors.As(err, &sqliteErr) && (sqliteErr.Code == sqlite3.ErrBusy || sqliteErr.Code == sqlite3.ErrLocked) {
			timer := time.NewTimer(10 * time.Millisecond)
			select {
			case <-ctx.Done():
				timer.Stop()
				return ctx.Err()
			case <-timer.C:
				continue
			}
		}
		return err
	}
}

import { useId, useState, type FormEvent } from 'react'
import { ChevronStepIcon } from './BoardIcons'
import { useI18n } from '../i18n'

const PAGE_SIZES = [50, 100] as const

function buildPageTokens(current: number, totalPages: number): Array<number | 'ellipsis-left' | 'ellipsis-right'> {
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, i) => i + 1)
  }
  const tokens: Array<number | 'ellipsis-left' | 'ellipsis-right'> = [1]
  const start = Math.max(2, Math.min(current - 1, totalPages - 3))
  const end = Math.min(totalPages - 1, Math.max(current + 1, 4))
  if (start > 2) tokens.push('ellipsis-left')
  for (let p = start; p <= end; p++) tokens.push(p)
  if (end < totalPages - 1) tokens.push('ellipsis-right')
  tokens.push(totalPages)
  return tokens
}

export function PaginationBar({
  page,
  limit,
  total,
  disabled = false,
  onPageChange,
  onLimitChange,
  onPrefetchPage,
}: {
  page: number
  limit: number
  total: number
  disabled?: boolean
  onPageChange: (nextPage: number) => void
  onLimitChange?: (nextLimit: number) => void
  onPrefetchPage?: (targetPage: number) => void
}) {
  const { m } = useI18n()
  const jumpInputId = useId()
  const [jumpDraft, setJumpDraft] = useState('')
  const totalPages = Math.max(1, Math.ceil(total / Math.max(1, limit)))
  const showPageSize = Boolean(onLimitChange) && (total > PAGE_SIZES[0] || limit !== 100)
  const showPages = totalPages > 1

  if (!showPages && !showPageSize) return null

  const tokens = buildPageTokens(page, totalPages)

  function handleJumpSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const parsed = Number.parseInt(jumpDraft.trim(), 10)
    if (!Number.isFinite(parsed)) return
    const clamped = Math.min(totalPages, Math.max(1, parsed))
    setJumpDraft('')
    if (clamped !== page) onPageChange(clamped)
  }

  return (
    <div className="leaderboard-pagination-wrap">
      {showPageSize && onLimitChange && (
        <div className="pagination-size-group" role="group" aria-label={m.panel.pageSizeLabel}>
          <span className="pagination-size-label" aria-hidden="true">{m.panel.pageSizeLabel}</span>
          {PAGE_SIZES.map((size) => (
            <button
              key={size}
              type="button"
              className="pagination-size-btn"
              aria-pressed={limit === size}
              disabled={disabled}
              onClick={() => { if (limit !== size) onLimitChange(size) }}
            >
              {size}
            </button>
          ))}
        </div>
      )}

      {showPages && (
        <nav className="leaderboard-pagination" aria-label={m.panel.paginationNavAria}>
          <button
            type="button"
            className="pagination-btn pagination-btn--step"
            disabled={disabled || page <= 1}
            aria-label={m.panel.prevPage}
            onPointerEnter={() => { if (page > 1) onPrefetchPage?.(page - 1) }}
            onFocus={() => { if (page > 1) onPrefetchPage?.(page - 1) }}
            onClick={() => onPageChange(page - 1)}
          >
            <ChevronStepIcon direction="prev" />
            <span className="pagination-step-label">{m.panel.prevPage}</span>
          </button>

          <div className="pagination-pages">
            {tokens.map((token) => (
              typeof token === 'number' ? (
                <button
                  key={token}
                  type="button"
                  className={`pagination-btn pagination-btn--num${token === page ? ' pagination-btn--active' : ''}`}
                  aria-label={m.panel.pageButtonAria(token)}
                  aria-current={token === page ? 'page' : undefined}
                  disabled={disabled}
                  onPointerEnter={() => { if (token !== page) onPrefetchPage?.(token) }}
                  onFocus={() => { if (token !== page) onPrefetchPage?.(token) }}
                  onClick={() => { if (token !== page) onPageChange(token) }}
                >
                  {token}
                </button>
              ) : (
                <span key={token} className="pagination-ellipsis" aria-hidden="true">…</span>
              )
            ))}
          </div>

          <span className="pagination-compact-status">
            {m.panel.pageStatus(page, totalPages)}
          </span>

          <button
            type="button"
            className="pagination-btn pagination-btn--step"
            disabled={disabled || page >= totalPages}
            aria-label={m.panel.nextPage}
            onPointerEnter={() => { if (page < totalPages) onPrefetchPage?.(page + 1) }}
            onFocus={() => { if (page < totalPages) onPrefetchPage?.(page + 1) }}
            onClick={() => onPageChange(page + 1)}
          >
            <span className="pagination-step-label">{m.panel.nextPage}</span>
            <ChevronStepIcon direction="next" />
          </button>

          {totalPages > 7 && (
            <form className="pagination-jump" onSubmit={handleJumpSubmit}>
              <label className="sr-only" htmlFor={jumpInputId}>{m.panel.jumpPageLabel}</label>
              <input
                id={jumpInputId}
                type="text"
                inputMode="numeric"
                pattern="[0-9]*"
                className="pagination-jump-input"
                value={jumpDraft}
                onChange={(event) => setJumpDraft(event.target.value.replace(/[^\d]/g, ''))}
                placeholder={String(page)}
                maxLength={7}
                disabled={disabled}
              />
              <button
                type="submit"
                className="pagination-btn pagination-btn--jump"
                disabled={disabled || !jumpDraft.trim()}
              >
                {m.panel.jumpPageSubmit}
              </button>
            </form>
          )}
        </nav>
      )}
    </div>
  )
}

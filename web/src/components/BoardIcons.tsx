import type { Board } from '../api/leaderboards'

// 纯内联几何图标集合：所有图标严格保持无文本节点与 aria-hidden，确保交互按钮 textContent 与无障碍名称纯净。
export function BoardIcon({ board, className }: { board: Board; className?: string }) {
  switch (board) {
    case 'usage':
      return (
        <svg className={className} width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
          <path d="M8 2 13.75 5.1 8 8.2 2.25 5.1 8 2Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
          <path d="M2.25 8.15 8 11.25l5.75-3.1" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M2.25 11.15 8 14.25l5.75-3.1" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" opacity=".78" />
        </svg>
      )
    case 'cost':
      return (
        <svg className={className} width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
          <circle cx="8" cy="8" r="6" stroke="currentColor" strokeWidth="1.5" />
          <path d="M8 4.25v7.5M10.1 6.15c0-.85-.94-1.4-2.1-1.4s-2.1.55-2.1 1.4.94 1.35 2.1 1.65 2.1.8 2.1 1.7-.94 1.45-2.1 1.45-2.1-.6-2.1-1.45" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      )
    case 'cache':
      return (
        <svg className={className} width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
          <path d="M12.6 5.6A5.25 5.25 0 0 0 3.15 6.85M3 3.6v3.35h3.35" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M3.4 10.4a5.25 5.25 0 0 0 9.45-1.25M13 12.4V9.05H9.65" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      )
    case 'success':
      return (
        <svg className={className} width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
          <path d="M8 1.85 13.25 3.9v3.85c0 3.28-2.2 5.45-5.25 6.45-3.05-1-5.25-3.17-5.25-6.45V3.9L8 1.85Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
          <path d="m5.65 8.05 1.6 1.6 3.2-3.35" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      )
    case 'ttft':
      return (
        <svg className={className} width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
          <path d="M8.85 1.75 3.6 8.65h4.05l-.55 5.6 5.3-6.9H8.35l.5-5.6Z" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
        </svg>
      )
  }
}

export function PodiumCrestIcon({ rank, className }: { rank: number; className?: string }) {
  if (rank === 1) {
    return (
      <svg className={className} width="18" height="18" viewBox="0 0 20 20" fill="none" aria-hidden="true" focusable="false">
        <path d="m2.5 6.5 3.8 3.2L10 3.5l3.7 6.2 3.8-3.2-1.6 8.5H4.1L2.5 6.5Z" fill="currentColor" fillOpacity=".18" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
        <path d="M4.5 17.2h11" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      </svg>
    )
  }
  return (
    <svg className={className} width="16" height="16" viewBox="0 0 18 18" fill="none" aria-hidden="true" focusable="false">
      <path d="M9 2.2 14.8 6.4 12.6 14.8H5.4L3.2 6.4 9 2.2Z" fill="currentColor" fillOpacity=".14" stroke="currentColor" strokeWidth="1.45" strokeLinejoin="round" />
      <circle cx="9" cy="9.1" r="2.1" stroke="currentColor" strokeWidth="1.35" />
    </svg>
  )
}

export function SearchIcon({ className }: { className?: string }) {
  return (
    <svg className={className} width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <circle cx="7.1" cy="7.1" r="4.6" stroke="currentColor" strokeWidth="1.5" />
      <path d="m10.6 10.6 3.1 3.1" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  )
}

export function CloseIcon({ className }: { className?: string }) {
  return (
    <svg className={className} width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M4.2 4.2 11.8 11.8M11.8 4.2 4.2 11.8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  )
}

export function StreamViewIcon({ className }: { className?: string }) {
  return (
    <svg className={className} width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M2.5 4.2h11M2.5 8h11M2.5 11.8h11" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" />
    </svg>
  )
}

export function BentoGridIcon({ className }: { className?: string }) {
  return (
    <svg className={className} width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <rect x="2.2" y="2.2" width="4.8" height="4.8" rx="1.3" stroke="currentColor" strokeWidth="1.45" />
      <rect x="9" y="2.2" width="4.8" height="4.8" rx="1.3" stroke="currentColor" strokeWidth="1.45" />
      <rect x="2.2" y="9" width="4.8" height="4.8" rx="1.3" stroke="currentColor" strokeWidth="1.45" />
      <rect x="9" y="9" width="4.8" height="4.8" rx="1.3" stroke="currentColor" strokeWidth="1.45" />
    </svg>
  )
}

export function RadarSparkIcon({ className }: { className?: string }) {
  return (
    <svg className={className} width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M8 1.8 13.8 6l-2.2 6.8H4.4L2.2 6 8 1.8Z" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
      <path d="M8 4.8 11 7l-1.1 3.5H6.1L5 7l3-2.2Z" fill="currentColor" fillOpacity=".26" stroke="currentColor" strokeWidth="1.2" strokeLinejoin="round" />
    </svg>
  )
}

export function ChevronStepIcon({ direction, className }: { direction: 'prev' | 'next'; className?: string }) {
  return (
    <svg className={className} width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path
        d={direction === 'prev' ? 'M9.8 3.8 5.6 8l4.2 4.2' : 'M6.2 3.8 10.4 8l-4.2 4.2'}
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}

export function SortDirectionIcon({
  direction,
  className,
}: {
  direction: 'asc' | 'desc' | null
  className?: string
}) {
  return (
    <svg
      className={className}
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      focusable="false"
      data-sort-direction={direction ?? 'none'}
    >
      {direction === 'asc' ? (
        <path
          d="M8 13V3M4.5 6.5 8 3l3.5 3.5"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ) : direction === 'desc' ? (
        <path
          d="M8 3v10M4.5 9.5 8 13l3.5-3.5"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ) : (
        <>
          <path
            d="M4.75 6 8 2.75 11.25 6"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M4.75 10 8 13.25 11.25 10"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </>
      )}
    </svg>
  )
}

export function TrendTriangleIcon({
  direction,
  className,
}: {
  direction: 'up' | 'down'
  className?: string
}) {
  return (
    <svg
      className={className}
      width="8"
      height="8"
      viewBox="0 0 10 10"
      fill="none"
      aria-hidden="true"
      focusable="false"
      data-trend-direction={direction}
    >
      <path
        d={direction === 'up' ? 'M5 2 8.5 7.6h-7L5 2Z' : 'M5 8 1.5 2.4h7L5 8Z'}
        fill="currentColor"
      />
    </svg>
  )
}

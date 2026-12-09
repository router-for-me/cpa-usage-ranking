import { useLayoutEffect, useRef, useState } from 'react'
import { clearSpotlight, primeSpotlight, trackSpotlight } from '../hooks/useKineticMotion'
import { formatLocalizedError, useI18n } from '../i18n'

export type ConfirmDialogTone = 'primary' | 'danger'

export function ConfirmDialog({
  title,
  detail,
  tone = 'primary',
  onCancel,
  onConfirm,
}: {
  title: string
  detail?: string
  tone?: ConfirmDialogTone
  onCancel: () => void
  onConfirm: () => Promise<void>
}) {
  const { locale, m } = useI18n()
  const dialog = useRef<HTMLDialogElement>(null)
  const running = useRef(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const errorMessage = error == null ? '' : formatLocalizedError(error, (msg) => msg.admin.errors.network, locale)
  useLayoutEffect(() => {
    const element = dialog.current!
    const trigger = document.activeElement as HTMLElement | null
    if (!element.open) element.showModal()
    element.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true })
    return () => { if (element.open) element.close(); if (trigger?.isConnected) trigger.focus({ preventScroll: true }) }
  }, [])
  async function confirm() {
    if (running.current) return
    running.current = true; setBusy(true); setError(null)
    try { await onConfirm(); onCancel() }
    catch (err) { setError(err ?? true) }
    finally { running.current = false; setBusy(false) }
  }
  const confirmButtonClass = tone === 'danger' ? 'admin-button--danger-solid' : 'admin-button--primary'
  return <dialog
    ref={dialog}
    className="confirm-dialog"
    aria-labelledby="confirm-title"
    onCancel={(event) => { event.preventDefault(); if (!busy) onCancel() }}
    onClick={(event) => { if (event.target === event.currentTarget && !busy) onCancel() }}
  >
    <div
      className={`confirm-dialog-body confirm-dialog-body--${tone} admin-spotlight`}
      data-tone={tone}
      onPointerEnter={primeSpotlight}
      onPointerMove={trackSpotlight}
      onPointerLeave={clearSpotlight}
    >
      <div className="confirm-dialog-head">
        <span className="confirm-dialog-emblem" aria-hidden="true">
          {tone === 'danger' ? (
            <svg viewBox="0 0 18 18" width="16" height="16" fill="none" focusable="false">
              <path d="M9 2.1L15.4 13.75C15.9 14.65 15.25 15.75 14.22 15.75H3.78C2.75 15.75 2.1 14.65 2.6 13.75L9 2.1Z" stroke="currentColor" strokeWidth="1.45" strokeLinejoin="round" />
              <path d="M9 6.8V10.4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
              <circle cx="9" cy="12.85" r="0.85" fill="currentColor" />
            </svg>
          ) : (
            <svg viewBox="0 0 18 18" width="16" height="16" fill="none" focusable="false">
              <circle cx="9" cy="9" r="6.75" stroke="currentColor" strokeWidth="1.45" />
              <path d="M6.25 9.15L8.15 11.05L11.95 7.25" stroke="currentColor" strokeWidth="1.55" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          )}
        </span>
        <h2 id="confirm-title">{title}</h2>
      </div>
      {detail && <p className="confirm-dialog-detail">{detail}</p>}
      {errorMessage && <p className="admin-error confirm-dialog-error" role="alert">{errorMessage}</p>}
      <div className="confirm-actions">
        <button className="admin-button confirm-cancel" type="button" disabled={busy} onClick={onCancel}>{m.admin.dialogCancel}</button>
        <button className={`admin-button ${confirmButtonClass}`} type="button" disabled={busy} onClick={() => void confirm()}>{m.admin.dialogConfirm}</button>
      </div>
    </div>
  </dialog>
}

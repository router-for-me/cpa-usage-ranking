import { useEffect, useRef, useState, type PointerEvent } from 'react'
import { formatLocalizedError, useI18n } from '../i18n'

function trackDialogSpotlight(event: PointerEvent<HTMLElement>) {
  const bounds = event.currentTarget.getBoundingClientRect()
  event.currentTarget.style.setProperty('--spot-x', `${(event.clientX - bounds.left).toFixed(1)}px`)
  event.currentTarget.style.setProperty('--spot-y', `${(event.clientY - bounds.top).toFixed(1)}px`)
  event.currentTarget.dataset.spotActive = 'true'
}

function clearDialogSpotlight(event: PointerEvent<HTMLElement>) {
  delete event.currentTarget.dataset.spotActive
}

export function ConfirmDialog({ title, detail, onCancel, onConfirm }: { title: string; detail?: string; onCancel: () => void; onConfirm: () => Promise<void> }) {
  const { locale, m } = useI18n()
  const dialog = useRef<HTMLDialogElement>(null)
  const running = useRef(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const errorMessage = error == null ? '' : formatLocalizedError(error, (msg) => msg.admin.errors.network, locale)
  useEffect(() => {
    const element = dialog.current!
    const trigger = document.activeElement as HTMLElement | null
    element.showModal()
    element.querySelector<HTMLButtonElement>('button')?.focus()
    return () => { element.close(); if (trigger?.isConnected) trigger.focus() }
  }, [])
  async function confirm() {
    if (running.current) return
    running.current = true; setBusy(true); setError(null)
    try { await onConfirm(); onCancel() }
    catch (err) { setError(err ?? true) }
    finally { running.current = false; setBusy(false) }
  }
  return <dialog
    ref={dialog}
    className="confirm-dialog"
    aria-labelledby="confirm-title"
    onCancel={(event) => { event.preventDefault(); if (!busy) onCancel() }}
    onClick={(event) => { if (event.target === event.currentTarget && !busy) onCancel() }}
  >
    <div className="confirm-dialog-body admin-spotlight" onPointerMove={trackDialogSpotlight} onPointerLeave={clearDialogSpotlight}>
      <div className="confirm-dialog-head">
        <span className="confirm-dialog-emblem" aria-hidden="true">
          <svg viewBox="0 0 18 18" width="16" height="16" fill="none" focusable="false">
            <path d="M9 2.1L15.4 13.75C15.9 14.65 15.25 15.75 14.22 15.75H3.78C2.75 15.75 2.1 14.65 2.6 13.75L9 2.1Z" stroke="currentColor" strokeWidth="1.45" strokeLinejoin="round" />
            <path d="M9 6.8V10.4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            <circle cx="9" cy="12.85" r="0.85" fill="currentColor" />
          </svg>
        </span>
        <h2 id="confirm-title">{title}</h2>
      </div>
      {detail && <p className="confirm-dialog-detail">{detail}</p>}
      {errorMessage && <p className="admin-error confirm-dialog-error" role="alert">{errorMessage}</p>}
      <div className="confirm-actions">
        <button className="admin-button confirm-cancel" type="button" disabled={busy} onClick={onCancel}>{m.admin.dialogCancel}</button>
        <button className="admin-button admin-button--primary" type="button" disabled={busy} onClick={() => void confirm()}>{m.admin.dialogConfirm}</button>
      </div>
    </div>
  </dialog>
}

import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { setLocale } from '../i18n'
import { ConfirmDialog } from './ConfirmDialog'

it('focuses cancel, prevents duplicate confirmation, defaults to primary tone, and keeps errors in the dialog', async () => {
  let finish!: (error: Error) => void
  const submit = vi.fn(() => new Promise<void>((_resolve, reject) => { finish = reject }))
  const cancel = vi.fn()
  const user = userEvent.setup()
  const { container } = render(<ConfirmDialog title="Confirm action?" onCancel={cancel} onConfirm={submit} />)
  expect(container.querySelector('.confirm-dialog-body')).toHaveAttribute('data-tone', 'primary')
  expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus()
  const confirmButton = screen.getByRole('button', { name: 'Confirm' })
  expect(confirmButton).toHaveClass('admin-button--primary')
  expect(confirmButton).not.toHaveClass('admin-button--danger-solid')
  await user.click(confirmButton)
  expect(confirmButton).toBeDisabled()
  await user.click(confirmButton)
  expect(submit).toHaveBeenCalledTimes(1)
  finish(new Error('Request failed'))
  expect(await screen.findByRole('alert')).toHaveTextContent('Request failed')
  await user.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(cancel).toHaveBeenCalledTimes(1)
})

it('uses danger surface and solid danger confirm button when tone is danger', () => {
  const { container } = render(
    <ConfirmDialog title="Delete item?" detail="Cannot be undone." tone="danger" onCancel={vi.fn()} onConfirm={vi.fn()} />,
  )
  const body = container.querySelector('.confirm-dialog-body')
  expect(body).toHaveClass('confirm-dialog-body--danger')
  expect(body).toHaveAttribute('data-tone', 'danger')
  const confirmButton = screen.getByRole('button', { name: 'Confirm' })
  expect(confirmButton).toHaveClass('admin-button--danger-solid')
  expect(confirmButton).not.toHaveClass('admin-button--primary')
})

it('renders Chinese dialog actions when locale is zh', () => {
  setLocale('zh')
  render(<ConfirmDialog title="确认操作？" onCancel={vi.fn()} onConfirm={vi.fn()} />)
  expect(screen.getByRole('button', { name: '取消' })).toBeVisible()
  expect(screen.getByRole('button', { name: '确认' })).toBeVisible()
})

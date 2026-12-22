import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SessionProvider } from '../../admin/SessionProvider'
import { setLocale } from '../../i18n'
import { SiteHeader } from '../SiteHeader'
import { ThemeSwitcher } from '../ThemeSwitcher'

function mockDarkMedia(initialDark: boolean) {
  let matches = initialDark
  const listeners = new Set<() => void>()
  vi.stubGlobal('matchMedia', vi.fn().mockImplementation((query: string) => ({
    matches: query === '(prefers-color-scheme: dark)' ? matches : false,
    media: query,
    onchange: null,
    addEventListener: (_event: string, listener: () => void) => {
      listeners.add(listener)
    },
    removeEventListener: (_event: string, listener: () => void) => {
      listeners.delete(listener)
    },
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })))
  return {
    setDark(next: boolean) {
      matches = next
      listeners.forEach((fn) => fn())
    },
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
  act(() => setLocale('en'))
})

describe('ThemeSwitcher', () => {
  it('cycles between auto, light, and dark modes with localized accessible labels', async () => {
    const media = mockDarkMedia(false)
    const user = userEvent.setup()
    render(<ThemeSwitcher />)

    const group = screen.getByRole('group', { name: 'Theme' })
    const buttons = within(group).getAllByRole('button')
    expect(buttons.map((button) => button.dataset.themeOption)).toEqual(['auto', 'light', 'dark'])

    const autoBtn = screen.getByRole('button', { name: 'Auto theme (follow system)' })
    const lightBtn = screen.getByRole('button', { name: 'Light theme' })
    const darkBtn = screen.getByRole('button', { name: 'Dark theme' })

    expect(autoBtn).toHaveAttribute('aria-pressed', 'true')
    expect(document.documentElement.dataset.theme).toBe('light')

    // 系统切深色时，auto 模式自动响应。
    act(() => media.setDark(true))
    expect(document.documentElement.dataset.theme).toBe('dark')

    // 显式切浅色后不再受系统深色影响。
    await user.click(lightBtn)
    expect(lightBtn).toHaveAttribute('aria-pressed', 'true')
    expect(autoBtn).toHaveAttribute('aria-pressed', 'false')
    expect(document.documentElement.dataset.theme).toBe('light')

    // 显式切深色。
    await user.click(darkBtn)
    expect(darkBtn).toHaveAttribute('aria-pressed', 'true')
    expect(document.documentElement.dataset.theme).toBe('dark')

    // 切换中文后标签同步更新。
    act(() => setLocale('zh'))
    expect(screen.getByRole('group', { name: '主题切换' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: '自动主题（跟随系统）' })).toHaveAttribute('title', '自动')
    expect(screen.getByRole('button', { name: '浅色主题' })).toHaveAttribute('title', '浅色')
    expect(screen.getByRole('button', { name: '深色主题' })).toHaveAttribute('title', '深色')
  })

  it('renders immediately to the left of LanguageSwitcher in SiteHeader', () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(() => {})))
    render(
      <SessionProvider>
        <SiteHeader current="leaderboards" board="usage" />
      </SessionProvider>,
    )
    const themeGroup = screen.getByRole('group', { name: 'Theme' })
    const langGroup = screen.getByRole('group', { name: 'Language' })
    expect(themeGroup.compareDocumentPosition(langGroup) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})

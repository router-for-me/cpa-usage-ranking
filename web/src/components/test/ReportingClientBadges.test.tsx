import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { setLocale } from '../../i18n'
import { resolveReportingClients } from '../../reportingClients'
import { ReportingClientBadges } from '../ReportingClientBadges'

afterEach(() => {
  act(() => setLocale('en'))
})

describe('resolveReportingClients', () => {
  it('resolves aliases in server order, deduplicates by canonical client, and ignores unknown or malformed values', () => {
    expect(resolveReportingClients([
      ' cpa-usage-keeper ',
      'ECPA',
      'oh-my-cpa',
      'keeper',
      'easy-cliproxyapi',
      'unknown-client',
      'cpamp',
      '',
      123,
      null,
    ])).toEqual([
      { id: 'keeper', name: 'Keeper' },
      { id: 'easy-cliproxyapi', name: 'EasyCLIProxyAPI' },
      { id: 'oh-my-cpa', name: 'Oh-My-CPA' },
    ])
  })

  it('returns an empty list for missing, empty, or unrecognized inputs', () => {
    expect(resolveReportingClients(undefined)).toEqual([])
    expect(resolveReportingClients(null)).toEqual([])
    expect(resolveReportingClients([])).toEqual([])
    expect(resolveReportingClients(['custom-agent', 'new-client', 42])).toEqual([])
  })
})

describe('ReportingClientBadges', () => {
  it('hides clients that do not have icons yet and renders nothing when none match', () => {
    const { container } = render(<ReportingClientBadges clients={['unrecognized', 'new-client']} />)
    expect(container.firstChild).toBeNull()
  })

  it('renders pure client logos and shows exact client name tooltip on hover', () => {
    const { container, rerender } = render(
      <ReportingClientBadges clients={['easy-cliproxyapi', 'cpa-usage-keeper', 'oh-my-cpa', 'future-client']} />,
    )
    const list = container.querySelector('[data-reporting-clients]') as HTMLElement
    expect(list).toHaveAttribute('role', 'list')
    expect(list).toHaveAttribute('aria-label', 'Reporting clients')

    const marks = Array.from(container.querySelectorAll<HTMLElement>('[data-reporting-client]'))
    expect(marks.map((el) => el.dataset.reportingClient)).toEqual([
      'easy-cliproxyapi',
      'keeper',
      'oh-my-cpa',
    ])
    expect(marks.map((el) => el.getAttribute('aria-label'))).toEqual([
      'EasyCLIProxyAPI',
      'Keeper',
      'Oh-My-CPA',
    ])
    expect(marks.every((el) => el.getAttribute('title') === null)).toBe(true)
    expect(marks[0].querySelector('img')).not.toBeNull()
    expect(marks[1].querySelector('svg')).not.toBeNull()
    expect(marks[2].querySelector('svg')).not.toBeNull()

    fireEvent.mouseEnter(marks[0])
    const ecpaTip = screen.getByRole('tooltip')
    expect(ecpaTip).toHaveTextContent('EasyCLIProxyAPI')
    expect(marks[0]).toHaveAttribute('aria-describedby', ecpaTip.id)

    fireEvent.mouseLeave(marks[0])
    expect(screen.queryByRole('tooltip')).toBeNull()

    fireEvent.mouseEnter(marks[1])
    expect(screen.getByRole('tooltip')).toHaveTextContent('Keeper')
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('tooltip')).toBeNull()

    fireEvent.mouseEnter(marks[2])
    expect(screen.getByRole('tooltip')).toHaveTextContent('Oh-My-CPA')
    fireEvent.scroll(window)
    expect(screen.queryByRole('tooltip')).toBeNull()

    act(() => setLocale('zh'))
    rerender(<ReportingClientBadges clients={['easy-cliproxyapi', 'cpa-usage-keeper', 'oh-my-cpa']} />)
    expect(container.querySelector('[data-reporting-clients]')).toHaveAttribute('aria-label', '上报客户端')
    fireEvent.mouseEnter(container.querySelector('[data-reporting-client="easy-cliproxyapi"]') as HTMLElement)
    expect(screen.getByRole('tooltip')).toHaveTextContent('EasyCLIProxyAPI')
  })

  it('omits list and img roles in decorative mode while still showing hover tooltip', () => {
    const { container } = render(<ReportingClientBadges clients={['keeper']} decorative />)
    const root = container.querySelector('[data-reporting-clients]') as HTMLElement
    const mark = container.querySelector('[data-reporting-client="keeper"]') as HTMLElement
    expect(root.getAttribute('role')).toBeNull()
    expect(mark.getAttribute('role')).toBeNull()
    expect(mark.getAttribute('title')).toBeNull()

    fireEvent.mouseEnter(mark)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Keeper')
    fireEvent.pointerDown(mark, { pointerType: 'mouse' })
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('ignores touch pointer events so mobile taps do not leave a stuck tooltip', () => {
    const { container } = render(<ReportingClientBadges clients={['oh-my-cpa']} />)
    const mark = container.querySelector('[data-reporting-client="oh-my-cpa"]') as HTMLElement
    fireEvent.pointerEnter(mark, { pointerType: 'touch' })
    fireEvent.mouseEnter(mark)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('clears tooltip state when the rendered client list changes so reused slots do not resurrect stale tooltips', () => {
    const { container, rerender } = render(<ReportingClientBadges clients={['keeper']} />)
    const mark = container.querySelector('[data-reporting-client="keeper"]') as HTMLElement
    fireEvent.mouseEnter(mark)
    expect(screen.getByRole('tooltip')).toHaveTextContent('Keeper')

    // 模拟筛选或切榜导致同一行槽位切换为其他参与者的客户端集合，再切回原集合且无悬停。
    rerender(<ReportingClientBadges clients={['keeper', 'oh-my-cpa']} />)
    expect(screen.queryByRole('tooltip')).toBeNull()

    rerender(<ReportingClientBadges clients={['keeper']} />)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })
})

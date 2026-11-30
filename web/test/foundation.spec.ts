import { expect, test } from '@playwright/test'

test('hides the login entry and admin pages when not configured', async ({ page, request }) => {
  test.skip(!!process.env.RANKING_TEST_ADMIN_CONFIG, 'Disabled-console check')
  expect(await (await request.get('/v1/admin/session')).json()).toEqual({ enabled: false, authenticated: false })
  await page.goto('/')
  await expect(page.getByRole('link', { name: /^(Sign in|Console|登录|控制台)$/ })).toHaveCount(0)
  expect((await request.get('/admin/login')).status()).toBe(404)
})

test('loads the real leaderboard without an introduction or health card', async ({ page, baseURL, request }, info) => {
  await expect.poll(async () => (await request.get('/readyz')).status()).toBe(200)
  const health = await request.get('/healthz')
  expect(health.status()).toBe(200)
  expect(await health.json()).toEqual({
    status: 'ok',
    version: expect.any(String),
    commit: expect.any(String),
  })
  const errors: string[] = []
  const externalRequests: string[] = []
  const healthRequests: string[] = []
  page.on('pageerror', (error) => errors.push(error.message))
  page.on('console', (message) => { if (message.type() === 'error') errors.push(message.text()) })
  page.on('request', (request) => {
    if (new URL(request.url()).origin !== baseURL) externalRequests.push(request.url())
    if (new URL(request.url()).pathname === '/healthz') healthRequests.push(request.url())
  })
  await page.goto('/')
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await expect(page.getByRole('heading', { level: 1 })).toContainText('CPA Usage')
  await expect(page.getByRole('heading', { name: 'Waiting for first usage report' })).toBeVisible()
  await expect(page.getByText(/ABOUT THE RANKING|LIVE CONNECTION/)).toHaveCount(0)
  await expect(page.getByRole('button', { name: /Check service connection|检查服务连接/ })).toHaveCount(0)
  const footer = page.locator('.site-footer')
  await expect(footer.locator('.footer-brand')).toHaveText('© 2026 CPA Usage Ranking')
  await expect(footer.locator('img')).toHaveAttribute('src', '/assets/brand/logo.svg')
  await expect(footer.getByRole('link', { name: 'License' })).toHaveAttribute('href', 'https://github.com/router-for-me/cpa-usage-ranking/blob/main/LICENSE')
  await expect(footer.getByRole('link', { name: 'GitHub repository' })).toHaveAttribute('href', 'https://github.com/router-for-me/cpa-usage-ranking')
  const lineBox = (await footer.locator('.footer-line').boundingBox())!
  const brandBox = (await footer.locator('.footer-brand').boundingBox())!
  const githubBox = (await footer.locator('.footer-github').boundingBox())!
  const footerBox = (await footer.boundingBox())!
  expect(Math.abs(lineBox.x + lineBox.width / 2 - footerBox.x - footerBox.width / 2)).toBeLessThan(1)
  expect(Math.abs((brandBox.y + brandBox.height / 2) - (githubBox.y + githubBox.height / 2))).toBeLessThan(2)
  await page.screenshot({ path: info.outputPath('desktop.png'), fullPage: true })
  expect(healthRequests).toEqual([])
  expect(errors).toEqual([])
  expect(externalRequests).toEqual([])
})

test('uses compact desktop sizing without scaling down mobile or applying page zoom', async ({ page }) => {
  await page.goto('/')
  const heading = page.getByRole('heading', { level: 1 })
  expect(await heading.evaluate((node) => parseFloat(getComputedStyle(node).fontSize))).toBeLessThan(34)
  expect((await page.locator('.site-header').boundingBox())!.height).toBeLessThanOrEqual(72)
  expect(await page.locator('body').evaluate((node) => getComputedStyle(node).zoom)).toBe('1')
  expect((await page.locator('.brand .project-icon').boundingBox())!.width).toBe(30)
  expect(await page.locator('.brand').evaluate((node) => getComputedStyle(node).columnGap)).toBe('10px')
  await page.setViewportSize({ width: 375, height: 812 })
  expect(await heading.evaluate((node) => parseFloat(getComputedStyle(node).fontSize))).toBe(34)
  expect((await page.locator('.site-header').boundingBox())!.height).toBeGreaterThanOrEqual(116)
  expect((await page.locator('.brand .project-icon').boundingBox())!.width).toBe(28)
  expect(await page.locator('.brand').evaluate((node) => getComputedStyle(node).columnGap)).toBe('10px')
})

for (const width of [320, 375, 768]) {
  test(`keeps the page readable without horizontal overflow at ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 812 })
    await page.goto('/')
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
    await expect(page.getByRole('navigation')).toBeVisible()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
    const footer = page.locator('.site-footer')
    await expect(footer.locator('.footer-brand')).toHaveText('© 2026 CPA Usage Ranking')
    await expect(footer.locator('img')).toHaveAttribute('src', '/assets/brand/logo.svg')
    const lineBox = (await footer.locator('.footer-line').boundingBox())!
    const footerBox = (await footer.boundingBox())!
    expect(Math.abs(lineBox.x + lineBox.width / 2 - footerBox.x - footerBox.width / 2)).toBeLessThan(1)
    if (width >= 375) {
      const brandBox = (await footer.locator('.footer-brand').boundingBox())!
      const githubBox = (await footer.locator('.footer-github').boundingBox())!
      expect(Math.abs((brandBox.y + brandBox.height / 2) - (githubBox.y + githubBox.height / 2))).toBeLessThan(2)
    }
    await expect(page.getByText(/ABOUT THE RANKING|LIVE CONNECTION/)).toHaveCount(0)
    if (width === 375) await page.screenshot({ path: info.outputPath('mobile.png'), fullPage: true })
  })
}

test('supports keyboard navigation of boards and periods', async ({ page }) => {
  await page.goto('/')
  await expect(page.getByRole('link', { name: /Skip to|跳到主要内容/ })).toHaveCount(0)
  await page.keyboard.press('Tab')
  await expect(page.getByRole('link', { name: 'CPA Usage Ranking Home', exact: true })).toBeFocused()
  for (const name of ['Switch language to English', 'Switch language to Chinese']) {
    await page.keyboard.press('Tab')
    await expect(page.getByRole('button', { name, exact: true })).toBeFocused()
  }
  await page.keyboard.press('Tab')
  await expect(page.getByRole('link', { name: 'Leaderboards', exact: true })).toBeFocused()
  for (const name of ['Overall', 'Token Usage', 'Cache Reuse', 'Reliability', 'First-Token Latency', 'Today', 'Yesterday', 'Weekly', 'Monthly']) {
    await page.keyboard.press('Tab')
    await expect(page.getByRole('button', { name, exact: true })).toBeFocused()
    if (name === 'Reliability' || name === 'Yesterday') await page.keyboard.press('Space')
  }
  await expect(page.getByRole('button', { name: 'Reliability' })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('button', { name: 'Yesterday' })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('heading', { name: 'Yesterday · Reliability' })).toBeVisible()
})

test('preserves API and missing-resource boundaries and ships source notices', async ({ request }) => {
  for (const path of ['/api/missing', '/assets/missing.js', '/missing-page']) {
    const response = await request.get(path, { headers: { Accept: 'text/html' } })
    expect(response.status()).toBe(404)
    expect(response.headers()['content-type']).toContain('application/json')
  }
  await expect.poll(async () => (await request.get('/readyz')).status()).toBe(200)
  const readiness = await request.get('/readyz')
  expect(await readiness.json()).toEqual({ status: 'ready' })
  const notices = await request.get('/assets/third-party-notices.txt')
  expect(notices.status()).toBe(200)
  expect(await notices.text()).toContain('MIT + Commons Clause')
  expect(await notices.text()).toContain('Copyright (c) 2025 David Haz')
})

test('serves decodable project icons and browser favicon variants', async ({ page }) => {
  await page.goto('/')
  await expect(page.locator('.brand .project-icon')).toBeVisible()
  await expect(page.locator('link[rel="icon"][type="image/svg+xml"]')).toHaveAttribute('href', '/favicon.svg?v=2')
  const files = ['/favicon.svg', '/assets/brand/logo.svg', '/assets/brand/project-icon.svg', '/assets/brand/favicon.ico',
    ...[16, 32, 48].map((size) => `/assets/brand/favicon-${size}.png`),
    ...[180, 192, 512].map((size) => `/assets/brand/project-icon-${size}.png`)]
  for (const file of files) {
    const size = await page.evaluate(async (src) => {
      const image = new Image()
      image.src = src
      await image.decode()
      return { width: image.naturalWidth, height: image.naturalHeight }
    }, file)
    expect(size.width).toBeGreaterThan(0)
    expect(size.width).toBe(size.height)
    const match = file.match(/-(\d+)\.png$/)
    if (match) expect(size.width).toBe(Number(match[1]))
  }
})

test.describe('touch interaction', () => {
  test.use({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true })
  test('can switch the board and period without hover', async ({ page }) => {
    await page.goto('/')
    await page.getByRole('button', { name: 'Token Usage' }).tap()
    await page.getByRole('button', { name: 'Yesterday' }).tap()
    await expect(page.getByRole('button', { name: 'Yesterday' })).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByRole('heading', { name: 'Yesterday · Token Usage' })).toBeVisible()
  })
})

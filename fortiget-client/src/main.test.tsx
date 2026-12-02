import { screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

it('mounts the app into the root element', async () => {
  document.body.innerHTML = '<div id="root"></div>'

  await import('./main.tsx')

  expect(
    (await screen.findByRole('heading', { name: 'Get started' })).textContent,
  ).toBe('Get started')
})

it('fails clearly when the root element is missing', async () => {
  document.body.innerHTML = ''
  vi.resetModules()

  await expect(import('./main.tsx')).rejects.toThrow(
    'Root element #root was not found.',
  )
})

import { screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

afterEach(() => {
  vi.unstubAllGlobals()
})

it('mounts the task list into the root element', async () => {
  document.body.innerHTML = '<div id="root"></div>'
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ tasks: [] }), {
        headers: { 'Content-Type': 'application/json' },
      }),
    ),
  )

  await import('./main.tsx')

  expect(
    (await screen.findByRole('heading', { name: 'Available tasks' })).textContent,
  ).toBe('Available tasks')
})

it('fails clearly when the root element is missing', async () => {
  document.body.innerHTML = ''
  vi.resetModules()

  await expect(import('./main.tsx')).rejects.toThrow(
    'Root element #root was not found.',
  )
})

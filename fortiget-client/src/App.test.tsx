import { act, cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import App from './App.tsx'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })

const malformedPayloads: Array<[string, unknown]> = [
  ['a string response', 'invalid'],
  ['a null response', null],
  ['a response without tasks', {}],
  ['a non-array task list', { tasks: 'invalid' }],
  ['a non-object task', { tasks: [null] }],
  ['a task without an ID', { tasks: [{ description: 'description' }] }],
  [
    'a task with a non-string ID',
    { tasks: [{ taskId: 1, description: 'description' }] },
  ],
  [
    'a task with a blank ID',
    { tasks: [{ taskId: ' ', description: 'description' }] },
  ],
  ['a task without a description', { tasks: [{ taskId: 'task-1' }] }],
  [
    'a task with a non-string description',
    { tasks: [{ taskId: 'task-1', description: 1 }] },
  ],
  [
    'a task with a blank description',
    { tasks: [{ taskId: 'task-1', description: ' ' }] },
  ],
]

it('renders tasks loaded from GET /api/tasks', async () => {
  const fetchMock = vi.fn().mockResolvedValue(
    jsonResponse({
      tasks: [
        {
          taskId: 'configure-vlan',
          description: 'Configure a VLAN.',
          configKey: 'private/config.yaml',
        },
      ],
    }),
  )
  vi.stubGlobal('fetch', fetchMock)

  render(<App />)

  expect(fetchMock).toHaveBeenCalledWith('/api/tasks')
  expect(await screen.findByText('configure-vlan')).toBeTruthy()
  expect(screen.getByText('Configure a VLAN.')).toBeTruthy()
  expect(screen.queryByText('private/config.yaml')).toBeNull()
})

it('shows loading while the task request is pending', async () => {
  let resolveRequest!: (response: Response) => void
  vi.stubGlobal(
    'fetch',
    vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveRequest = resolve
        }),
    ),
  )

  render(<App />)

  expect(screen.getByText('Loading tasks...')).toBeTruthy()
  resolveRequest(jsonResponse({ tasks: [] }))
  expect(await screen.findByText('No tasks are available yet.')).toBeTruthy()
})

it('shows an empty message for an empty catalogue', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({ tasks: [] })))

  render(<App />)

  expect(await screen.findByText('No tasks are available yet.')).toBeTruthy()
})

it('shows an error when the request fails', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse({}, 503)))

  render(<App />)

  expect(
    await screen.findByText('Unable to load tasks. Please try again.'),
  ).toBeTruthy()
})

it('shows an error when the request is rejected', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Network error')))

  render(<App />)

  expect(
    await screen.findByText('Unable to load tasks. Please try again.'),
  ).toBeTruthy()
})

it('does not show an error when a rejected request settles after unmount', async () => {
  let rejectRequest!: (reason: Error) => void
  const request = new Promise<Response>((_resolve, reject) => {
    rejectRequest = reject
  })
  vi.stubGlobal('fetch', vi.fn(() => request))

  const { unmount } = render(<App />)
  unmount()

  await act(async () => {
    rejectRequest(new Error('Network error'))
    await request.catch(() => undefined)
  })

  expect(screen.queryByText('Unable to load tasks. Please try again.')).toBeNull()
})

it.each(malformedPayloads)(
  'shows an error when the task response is malformed: %s',
  async (_name, payload) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(jsonResponse(payload)))

    render(<App />)

    expect(
      await screen.findByText('Unable to load tasks. Please try again.'),
    ).toBeTruthy()
  },
)

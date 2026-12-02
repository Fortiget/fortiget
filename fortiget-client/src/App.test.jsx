import { fireEvent, render, screen } from '@testing-library/react'
import { expect, it } from 'vitest'
import App from './App.jsx'

it('renders the app and increments the counter', () => {
  render(<App />)

  expect(screen.getByRole('heading', { name: 'Get started' }).textContent).toBe(
    'Get started',
  )
  expect(screen.getByRole('button').textContent).toBe('Count is 0')

  fireEvent.click(screen.getByRole('button', { name: 'Count is 0' }))

  expect(screen.getByRole('button').textContent).toBe('Count is 1')
})

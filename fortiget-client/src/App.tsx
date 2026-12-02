import { useEffect, useState } from 'react'

interface Task {
  taskId: string
  description: string
}

type TaskListState =
  | { status: 'loading' }
  | { status: 'loaded'; tasks: Task[] }
  | { status: 'error' }

function isTaskList(value: unknown): value is { tasks: Task[] } {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('tasks' in value) ||
    !Array.isArray(value.tasks)
  ) {
    return false
  }

  return value.tasks.every(
    (task: unknown) =>
      typeof task === 'object' &&
      task !== null &&
      'taskId' in task &&
      typeof task.taskId === 'string' &&
      task.taskId.trim().length > 0 &&
      'description' in task &&
      typeof task.description === 'string' &&
      task.description.trim().length > 0,
  )
}

function App() {
  const [state, setState] = useState<TaskListState>({ status: 'loading' })

  useEffect(() => {
    let active = true

    async function loadTasks() {
      try {
        const response = await fetch('/api/tasks')
        if (!response.ok) {
          throw new Error('Task request failed.')
        }

        const payload: unknown = await response.json()
        if (!isTaskList(payload)) {
          throw new Error('Task response was malformed.')
        }

        if (active) {
          setState({ status: 'loaded', tasks: payload.tasks })
        }
      } catch {
        if (active) {
          setState({ status: 'error' })
        }
      }
    }

    void loadTasks()

    return () => {
      active = false
    }
  }, [])

  return (
    <main>
      <h1>Available tasks</h1>
      {state.status === 'loading' && <p>Loading tasks...</p>}
      {state.status === 'error' && (
        <p role="alert">Unable to load tasks. Please try again.</p>
      )}
      {state.status === 'loaded' && state.tasks.length === 0 && (
        <p>No tasks are available yet.</p>
      )}
      {state.status === 'loaded' && state.tasks.length > 0 && (
        <ul>
          {state.tasks.map(({ taskId, description }) => (
            <li key={taskId}>
              <h2>{taskId}</h2>
              <p>{description}</p>
            </li>
          ))}
        </ul>
      )}
    </main>
  )
}

export default App

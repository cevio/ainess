import hooks from './hooks.cjs'
import styles from './release.module.css'
import './counter.css'

const { useActionState, useState } = hooks

/** @param {{ initial: number; save: (previous: string, form: FormData) => Promise<string> }} props */
export function Counter({ initial, save }) {
  const [count, setCount] = useState(initial)
  const [result, submit] = useActionState(save, '')
  return <>
    <small>{process.env.NODE_ENV ?? 'development'}</small>
    <button className={`counter ${styles.accent}`} onClick={() => setCount(count + 1)}>client button label {count}</button>
    <form action={submit}>
      <input aria-label="Title" name="title" />
      <button type="submit">Save</button>
      <output>{result}</output>
    </form>
  </>
}

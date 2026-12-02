'use client'

import { useActionState } from 'react'
import { useRouter } from 'next/navigation.js'
import { saveNative } from './actions.js'

export function NativeForm() {
  const [result, action] = useActionState(saveNative, '')
  const router = useRouter()
  return <form action={action}>
    <label>Native title <input name="title" /></label>
    <button type="submit">Native submit</button>
    <button type="button" onClick={() => router.refresh()}>Refresh Next page</button>
    <output>{result}</output>
  </form>
}

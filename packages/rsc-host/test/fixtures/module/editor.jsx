'use client'

import { useActionState, useEffect, useState } from 'react'
import './editor.css'

/** @param {{ save: (previous: string, form: FormData) => Promise<string> }} props */
export function Editor({ save }) {
  const [result, action] = useActionState(save, '')
  const [hydrated, setHydrated] = useState(false)
  useEffect(() => { setHydrated(true) }, [])
  return <form action={action} data-hydrated={hydrated ? 'true' : 'false'}>
    <label>Title <input name="title" /></label>
    <button className="preview-save" type="submit">Save</button>
    <output>{result}</output>
  </form>
}

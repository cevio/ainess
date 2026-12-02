'use client'

import { useActionState, useEffect, useRef } from 'react'

/** @param {{title: string; save: (previous: string, form: FormData) => Promise<string>}} props */
export default function Editor({ title, save }) {
  const form = useRef(/** @type {HTMLFormElement | null} */ (null))
  const [saved, submit] = useActionState(save, '')
  useEffect(() => {
    if (form.current) form.current.dataset.hydrated = 'true'
  }, [])
  return <form ref={form} action={submit}>
    <label>{title} title<input name="title" /></label>
    <button type="submit">Save</button>
    <output>{saved}</output>
  </form>
}

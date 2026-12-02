import { useId } from 'react'
import { saveTitle } from './actions.js'
import { Editor } from './editor.jsx'
import { release } from './release.js'

/** @param {{ input: { title: string, observe?: boolean } }} props */
export default function Preview({ input }) {
  return <section id={useId()} aria-label={release}>
    {input.observe && <script src="/host/observe.js" />}
    {input.observe && <script data-release={release}>{'document.dispatchEvent(new Event("release-script"))'}</script>}
    <h2>{release}</h2>
    <p>{input.title}</p>
    <Editor save={saveTitle} />
  </section>
}

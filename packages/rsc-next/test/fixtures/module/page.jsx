import { useId } from 'react'
import Editor from './editor.jsx'
import { save } from './actions.js'
import { title } from './release.js'

export default function Page() {
  return <section id={useId()}>
    <h2>{title}</h2>
    <script type="application/json" data-build-state={title}>{JSON.stringify({ title })}</script>
    <script data-build-script={title} dangerouslySetInnerHTML={{
      __html: `document.dispatchEvent(new CustomEvent('build-script', { detail: ${JSON.stringify(title)} }))`,
    }} />
    <Editor title={title} save={save} />
  </section>
}

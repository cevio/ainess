import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { buildRscModule } from '@ainess/rsc-build'

// Both independently published applications use the same package. The default builds
// each bundle it. A separate test supplies it through an explicit, stable import map.
export const shell = `
  import { createElement as h, useLayoutEffect, useState } from 'react'
  if (typeof window !== 'undefined') window.shellLoads = (window.shellLoads ?? 0) + 1
  export function Shell({ children, version }) {
    const [open, setOpen] = useState(false)
    const [ready, setReady] = useState(false)
    useLayoutEffect(() => setReady(true), [])
    useLayoutEffect(() => { if (open) performance.mark('operated') }, [open])
    return h('main', { 'data-release': version, 'data-ready': ready },
      h('button', { id: 'sidebar', onClick: () => setOpen(!open) }, open ? 'Opened' : 'Sidebar'),
      h('a', { href: '/directory/v1/account' }, 'Account'),
      children)
  }`

/** @param {string} directory @param {string} moduleId @param {string} buildId @param {boolean} shared */
export async function publishNavigation(directory, moduleId, buildId, shared) {
  const version = moduleId + '-' + buildId
  const root = join(directory, version)
  const outputDir = join(root, 'publication')
  await mkdir(join(root, 'node_modules', 'dashboard-shell'), { recursive: true })
  const files = {
    'node_modules/dashboard-shell/index.js': shell,
    'version.js': `export const version = '${version}'`,
    'theme.css': `:root { --release: ${version} }`,
    'layout.jsx': `'use client'
      import { Shell } from 'dashboard-shell'
      import { version } from './version'
      import './theme.css'
      export default function Layout({ children }) { return <Shell version={version}>{children}</Shell> }`,
    'home.jsx': `import Layout from './layout'
      import Avatar from './avatar'
      import Menu from './menu'
      export default function Home({ input }) {
        return <Layout><Avatar/><Menu/><a href={'/directory/v1/list?rows=' + input.rows}>List</a></Layout>
      }`,
    'menu.jsx': `'use client'
      import { useState } from 'react'
      export default function Menu() {
        const [open, setOpen] = useState(false)
        return <button id="menu" onClick={() => setOpen(!open)}>{open ? 'Settings' : 'Menu'}</button>
      }`,
    'list.jsx': `import Layout from './layout'
      import Avatar from './avatar'
      import Icon from './icon'
      import Toggle from './toggle'
      import Pager from './pager'
      export default function List({ input }) {
        return <Layout><Avatar/><Icon/>
          <a href={'/overview/v1/home?rows=' + input.rows}>Overview</a>
          <table><tbody>
            {Array.from({ length: input.rows }, (_, i) => <tr key={i}><td>User {i}</td><td><Toggle/></td></tr>)}
          </tbody></table><Pager/></Layout>
      }`,
    'account.jsx': `import Layout from './layout'
      import Avatar from './avatar'
      import Icon from './icon'
      import Form from './form'
      export default function Account() { return <Layout><Avatar/><Icon/><Form/></Layout> }`,
    'state.js': `import { version } from './version'
      export const order = typeof window === 'undefined' ? [] : ((window.starts ??= {})[version] ??= [])
      order.push('state')
      export let edits = 0
      export function edit() { edits++ }`,
    'tone.js': `export function tone(value) { return value ? 'active' : 'default' }`,
    'glyph.js': `export function glyph(label) { return label[0].toUpperCase() }`,
    'button.jsx': `import { tone } from './tone'
      export function Button({ onClick, children }) {
        return <button className={tone(!!onClick)} onClick={onClick}>{children}</button>
      }`,
    'field.js': `import { order } from './state'
      order.push('field')
      export function label(active) { return active ? 'Enabled' : 'Disabled' }`,
    'avatar.jsx': `'use client'
      import { useState } from 'react'
      import { glyph } from './glyph'
      import { tone } from './tone'
      export default function Avatar() {
        const [show, setShow] = useState(false)
        return <button id="avatar" className={tone(show)} onClick={() => setShow(!show)}>
          {show ? 'User' : glyph('user')}
        </button>
      }`,
    'icon.jsx': `'use client'
      import { glyph } from './glyph'
      import { edits } from './state'
      export default function Icon() { return <i title="icon">{glyph('people')}{edits}</i> }`,
    'form.jsx': `'use client'
      import { label } from './field'
      import { Button } from './button'
      import { order } from './state'
      order.push('account')
      export default function Form() {
        return <form data-page="account-only"><Button>{label(true)}</Button></form>
      }`,
    'toggle.jsx': `'use client'
      import { useState, useLayoutEffect } from 'react'
      import { Button } from './button'
      import { label } from './field'
      import { edit, order } from './state'
      import { version } from './version'
      order.push('row')
      export default function Toggle() {
        const [active, setActive] = useState(false)
        useLayoutEffect(() => { if (active) performance.mark('operated') }, [active])
        return <Button onClick={() => { edit(); setActive(true) }}>{version + ' ' + label(active)}</Button>
      }`,
    'pager.jsx': `'use client'
      import { useState } from 'react'
      import { edits } from './state'
      import { Button } from './button'
      import { glyph } from './glyph'
      export default function Pager() {
        const [value, setValue] = useState(glyph('next'))
        return <footer data-page="list-only">
          <Button onClick={() => setValue('Edits ' + edits)}>{value}</Button>
          <button id="details" onClick={async () => setValue((await import('./detail')).title)}>Details</button>
        </footer>
      }`,
    'detail.js': "export const title = 'detail-only'",
  }
  await Promise.all(Object.entries(files).map(([path, source]) => writeFile(join(root, path), source)))
  await buildRscModule({
    root, outputDir, moduleId, buildId,
    entries: moduleId === 'overview'
      ? { home: { source: './home.jsx' } }
      : { list: { source: './list.jsx' }, account: { source: './account.jsx' } },
    browserSharedModules: shared ? ['react', 'react/jsx-runtime', 'dashboard-shell'] : undefined,
  })
  return outputDir
}

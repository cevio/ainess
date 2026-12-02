import { Counter } from './client.jsx'
import { save } from './actions.js'

/** @param {{ input: { title: string; initial: number } }} props */
export default async function Listing({ input }) {
  return <section><h1>{input.title}</h1><Counter initial={input.initial} save={save} /></section>
}

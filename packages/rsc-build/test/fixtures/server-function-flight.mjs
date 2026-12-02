import { text } from 'node:stream/consumers'
import { loadRscRenderer } from '@ainess/rsc/modules'

const renderer = await loadRscRenderer(process.argv[2])
const { moduleId, buildId, entries } = renderer.manifest
const stream = await renderer.render({ target: { moduleId, buildId, entryId: entries[0] }, input: null, context: null })
try {
  process.stdout.write(await text(stream.flight))
} finally {
  await stream.close()
}

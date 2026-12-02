import { workerData } from 'node:worker_threads'
import { loadRscRenderer } from '@ainess/rsc/modules'
import { serveRscWorker } from '@ainess/rsc/worker'

if (typeof workerData !== 'string') throw new TypeError('A web Worker requires a publication directory')
const renderer = await loadRscRenderer(workerData)
serveRscWorker(renderer, { functions: renderer.functions })

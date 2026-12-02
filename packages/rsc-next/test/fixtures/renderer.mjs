import { workerData } from 'node:worker_threads'
import { loadRscRenderer } from '@ainess/rsc/modules'
import { serveRscWorker } from '@ainess/rsc/worker'

const renderer = await loadRscRenderer(workerData.directory)
serveRscWorker(renderer, { functions: renderer.functions })

import { workerData } from 'node:worker_threads'
import type { VerifiedRscArtifact } from './artifact.js'
import { importRscRenderer } from './load-renderer.js'
import { serveRscWorker } from './worker.js'

// Only the same-deployment startRscArtifactWorker() wrapper supplies this immutable publication.
const renderer = await importRscRenderer(workerData as VerifiedRscArtifact)
serveRscWorker(renderer, { functions: renderer.functions })

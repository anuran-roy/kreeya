#!/usr/bin/env bun
import { KreeyaDaemon } from './daemon'

async function main() {
  const daemon = new KreeyaDaemon({
    watchConfig: true,
    enableReviewWorkflow: true,
    autoStartClassifier: true,
  })
  await daemon.start()
  console.log(`kreeyad listening on ${daemon.socketPath} (pid=${process.pid})`)

  const shutdown = async () => {
    await daemon.stop()
    process.exit(0)
  }
  process.on('SIGINT', shutdown)
  process.on('SIGTERM', shutdown)
}

if (import.meta.main) {
  main().catch((err) => {
    console.error('kreeyad failed to start:', err)
    process.exit(1)
  })
}

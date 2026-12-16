import { loadConfig } from '../config.js'
import { createPool, listTickets } from '../db.js'
import { createPublisher } from '../kafka.js'
import { buildApp } from './app.js'

const config = loadConfig()
const publisher = createPublisher(config.kafkaBrokers)
const pool = createPool(config.databaseUrl)
const app = buildApp(
  {
    publish: (topic, key, value) => publisher.publish(topic, key, value),
    tickets: (opts) => listTickets(pool, opts),
  },
  { allowedHosts: config.allowedHosts },
)

let shuttingDown = false
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return
  shuttingDown = true
  app.log.info({ signal }, 'shutting down')
  try {
    await app.close()
    await publisher.close()
    await pool.end()
    process.exit(0)
  } catch (error) {
    app.log.error({ errorName: error instanceof Error ? error.name : typeof error }, 'shutdown failed')
    process.exit(1)
  }
}

process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))

// 0.0.0.0 is the container-internal bind; docker-compose publishes the port on 127.0.0.1 only.
try {
  await app.listen({ host: '0.0.0.0', port: 3000 })
} catch (error) {
  app.log.error({ errorName: error instanceof Error ? error.name : typeof error }, 'listen failed')
  await publisher.close().catch(() => undefined)
  await pool.end().catch(() => undefined)
  process.exit(1)
}

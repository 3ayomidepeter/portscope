// Independent test process: exercises the real main-process service and journal
// across process loss without introducing a test endpoint into production IPC.
import { createInterface } from 'node:readline'
import { FirmwareTransferService } from '../src/main/services/firmware-transfer'
import { TcpTransport } from '../src/main/services/tcp-transport'

const port = Number(process.argv[2]), journalPath = process.argv[3]
if (!Number.isInteger(port) || port < 1 || port > 65535 || !journalPath) throw Error('Invalid isolated firmware client arguments')
const service = new FirmwareTransferService({ enabled: true,
  createTransport: () => new TcpTransport(port), journalPath,
  config: () => ({ path: `127.0.0.1:${port}`, baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none', lineEnding: 'lf', timeoutMs: 2000 }),
})
const emit = (event: unknown) => process.stdout.write(JSON.stringify(event) + '\n')
const unsubscribe = service.subscribe(snapshot => emit({ event: 'snapshot', snapshot }))
const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
let shuttingDown = false
async function shutdown() {
  if (shuttingDown) return
  shuttingDown = true
  input.close(); unsubscribe(); await service.dispose(); emit({ event: 'stopped' })
}
input.on('line', line => {
  void (async () => {
    const message = JSON.parse(line) as { id: number; command: string; path?: string; chunkSize?: number }
    try {
      let result: unknown
      switch (message.command) {
        case 'select': result = await service.selectFile(message.path ?? ''); break
        case 'start': result = await service.start({ chunkSize: message.chunkSize ?? 4096 }); break
        case 'resume': result = await service.resume(); break
        case 'cancel': result = await service.cancel(); break
        case 'snapshot': result = service.snapshot(); break
        case 'shutdown': await shutdown(); result = true; break
        default: throw Error('Unknown isolated firmware client control')
      }
      emit({ event: 'reply', id: message.id, result })
    } catch (error) { emit({ event: 'reply', id: message.id, error: String(error) }) }
  })().catch(error => { console.error(error); process.exitCode = 1 })
})
input.once('close', () => { void shutdown().catch(error => { console.error(error); process.exitCode = 1 }) })
emit({ event: 'ready', pid: process.pid, snapshot: service.snapshot() })

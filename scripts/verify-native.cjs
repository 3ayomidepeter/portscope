// Electron runtime verification: read-only enumeration, never opens a port.
const { app } = require('electron')
const path = require('node:path')
app.whenReady().then(async () => {
  const modulePath = process.argv[2] ? path.resolve(process.argv[2]) : 'serialport'
  const { SerialPort } = require(modulePath)
  const ports = await SerialPort.list()
  if (!Array.isArray(ports)) throw Error('SerialPort.list did not return an array')
  console.log(`Native serial binding loaded on ${process.platform}/${process.arch}; ${ports.length} port(s) enumerated`)
  app.exit(0)
}).catch(error => { console.error('Native serial verification failed:', error.message); app.exit(1) })

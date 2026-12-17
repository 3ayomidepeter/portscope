import { describe, expect, it } from 'vitest'
import { createSimulator } from './simulator'
describe('simulator terminal protocol', () => {
  it('supports documented commands only while connected', () => {
    const simulator = createSimulator()
    expect(simulator.command('PING').reply).toBe('Connect first')
    simulator('connect')
    expect(simulator.command('PING').reply).toBe('PONG')
    expect(simulator.command('VERSION').version).toBe('1.4.2')
    expect(simulator.command('STATUS').reply).toBe('SIM-01 Connected')
    expect(simulator.command('INFO').reply).toContain('virtual')
    expect(simulator.command('HELP').reply).toContain('UPTIME')
    expect(simulator.command('ECHO hello').reply).toBe('hello')
    expect(simulator.command('UPTIME').reply).toMatch(/^UPTIME \d+s$/)
    expect(simulator.command('INVALID').reply).toBe('ERROR Unknown command')
    simulator('drop'); expect(simulator.command('PING').reply).toBe('Connect first')
    expect(simulator('connect').version).toBe('—')
  })
})

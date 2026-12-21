import { rename } from 'node:fs/promises'

/** Atomic checkpoint replacement; never delete the old checkpoint to work around a lock. */
export async function replaceFirmwareCheckpoint(source: string, destination: string, dependencies: {
  platform?: NodeJS.Platform
  replace?: typeof rename
  wait?: (milliseconds: number) => Promise<void>
} = {}): Promise<void> {
  const replace = dependencies.replace ?? rename
  const wait = dependencies.wait ?? (milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)))
  const delays = [10, 20, 40, 80, 160]
  for (let attempt = 0; ; attempt++) {
    try { await replace(source, destination); return }
    catch (error) {
      // Windows file-sharing collisions can temporarily deny an atomic rename.
      // Persistent permission errors still fail after six attempts / 310 ms.
      if ((dependencies.platform ?? process.platform) !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '') || attempt === delays.length) throw error
      await wait(delays[attempt])
    }
  }
}

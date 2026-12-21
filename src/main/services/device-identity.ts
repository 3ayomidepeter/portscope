/** Main-only evidence. Never serialize these values into IPC, logs or preferences. */
export interface DeviceIdentity { instanceId: string; reliableId?: string; origin?: 'native' | 'cim'; reliableOrigin?: 'native' | 'cim' }

/** Duplicate rows with contradictory identity cannot establish physical continuity. */
export function collectNativeIdentity(identities: Map<string, DeviceIdentity>, conflicts: Set<string>, path: string, identity: DeviceIdentity): void {
  if (conflicts.has(path)) return
  const previous = identities.get(path)
  if (previous && previous.instanceId !== identity.instanceId) { identities.delete(path); conflicts.add(path) }
  else identities.set(path, identity)
}

export function nativeIdentity(raw: { serialNumber?: unknown; vendorId?: unknown; productId?: unknown }): DeviceIdentity | undefined {
  const { serialNumber, vendorId, productId } = raw
  if (typeof serialNumber !== 'string' || !serialNumber.trim() || serialNumber.length > 256 || /^(?:0+|unknown|none|n\/a)$/i.test(serialNumber.trim())) return undefined
  if (typeof vendorId !== 'string' || typeof productId !== 'string' || !/^[\da-f]{4}$/i.test(vendorId) || !/^[\da-f]{4}$/i.test(productId)) return undefined
  const key = JSON.stringify(['usb-serial', vendorId.toUpperCase(), productId.toUpperCase(), serialNumber.trim()])
  return { instanceId: key, reliableId: key, origin: 'native', reliableOrigin: 'native' }
}

export function cimIdentity(raw: { PNPDeviceID?: string; UniqueId?: boolean }): DeviceIdentity | undefined {
  const id = raw.PNPDeviceID?.trim().toUpperCase()
  if (!id || id.length > 2048) return undefined
  // An ordinary PNP instance may be location-derived. Only the driver's explicit
  // CM_DEVCAP_UNIQUEID capability authorizes a physical reconnection association.
  return { instanceId: id, origin: 'cim', ...(raw.UniqueId === true ? { reliableId: id, reliableOrigin: 'cim' as const } : {}) }
}

import type { PortScopeAPI } from '../../shared/contracts'
declare global { interface Window { portScope?: PortScopeAPI } }
export {}

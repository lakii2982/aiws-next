import { forwardRef, useSyncExternalStore, type ComponentPropsWithoutRef } from 'react'
import type { OfficeConnection } from './rpc.ts'

export function useOfficeConnection(connection: OfficeConnection) {
  const state = useSyncExternalStore(connection.state.subscribe, connection.state.getSnapshot)
  const generation = useSyncExternalStore(connection.generation.subscribe, connection.generation.getSnapshot)
  return { generation, offline: state === 'disconnected' || state === 'connecting' }
}

export function OfficeSurface({ kind, ...props }: ComponentPropsWithoutRef<'section'> & { kind: string }) {
  return <section {...props} className={`aiws-office aiws-office-${kind}`} />
}

export function Toolbar({ children }: ComponentPropsWithoutRef<'header'>) {
  return <header className="aiws-office-toolbar">{children}</header>
}

export const Button = forwardRef<HTMLButtonElement, ComponentPropsWithoutRef<'button'>>(function Button({ type = 'button', ...props }, ref) {
  return <button className="aiws-office-button" type={type} ref={ref} {...props} />
})

export function Muted(props: ComponentPropsWithoutRef<'p'>) {
  return <p className="aiws-office-muted" {...props} />
}

export function Notice(props: ComponentPropsWithoutRef<'p'>) {
  return <p className="aiws-office-notice" {...props} />
}

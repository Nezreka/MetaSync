'use client'

import { useEffect, useRef, useState } from 'react'
import { BrandLockup, BrandMark } from './brand'
import { DashboardNav } from './dashboard-nav'
import { IconClose, IconMenu } from './icons'

// The dashboard frame: sticky glass sidebar on md+, and — new in the
// overhaul — a mobile top bar with a slide-in drawer, so phone users
// get the same navigation, account block, and sign-out that desktop
// has (previously the sidebar simply vanished below md).
export function DashboardShell({
  name,
  email,
  isAdmin,
  signOut,
  children,
}: {
  name: string
  email: string
  isAdmin: boolean
  signOut: React.ReactNode
  children: React.ReactNode
}) {
  const [open, setOpen] = useState(false)
  const menuButtonRef = useRef<HTMLButtonElement>(null)
  const drawerRef = useRef<HTMLDivElement>(null)
  const closeButtonRef = useRef<HTMLButtonElement>(null)
  const initial = (name || email || '?').trim().charAt(0).toUpperCase()

  // The drawer declares aria-modal, so it behaves like one while open:
  // Escape closes it, body scroll locks, focus lands inside the drawer
  // and stays there (simple trap), and closing returns focus to the
  // Menu button that opened it.
  useEffect(() => {
    if (!open) return
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const menuButton = menuButtonRef.current
    closeButtonRef.current?.focus()

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false)
        return
      }
      if (e.key === 'Tab' && drawerRef.current) {
        const focusables = drawerRef.current.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled])',
        )
        if (focusables.length === 0) return
        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault()
          last.focus()
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault()
          first.focus()
        }
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.body.style.overflow = prevOverflow
      document.removeEventListener('keydown', onKeyDown)
      menuButton?.focus()
    }
  }, [open ])

  const account = (
    <div className="border-t border-white/10 px-5 py-4">
      <div className="flex items-center gap-3">
        <span className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#1db954]/15 text-sm font-semibold text-[#1ed760]">
          {initial}
        </span>
        <div className="min-w-0">
          <p className="truncate text-sm text-white/80">{name || email}</p>
          <p className="truncate text-xs text-white/35">{email}</p>
        </div>
      </div>
      <div className="mt-3">{signOut}</div>
    </div>
  )

  return (
    <div className="flex min-h-screen">
      {/* Desktop sidebar */}
      <aside className="sidebar-glass sticky top-0 hidden h-screen w-64 shrink-0 flex-col md:flex">
        <div className="px-5 pb-6 pt-6">
          <BrandLockup href="/dashboard" />
        </div>
        <DashboardNav isAdmin={isAdmin} />
        {account}
      </aside>

      {/* Mobile top bar */}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-40 flex h-14 items-center justify-between border-b border-white/[0.06] bg-[#0a0a0a]/85 px-4 backdrop-blur-md md:hidden">
          <span className="inline-flex items-center gap-2.5">
            <BrandMark size={30} />
            <span className="text-[15px] font-semibold tracking-tight">MetaSync</span>
          </span>
          <button
            ref={menuButtonRef}
            type="button"
            onClick={() => setOpen(true)}
            aria-label="Open navigation"
            className="btn-ghost inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium"
          >
            <IconMenu className="h-4 w-4" />
            Menu
          </button>
        </header>

        <main className="min-w-0 flex-1">{children}</main>
      </div>

      {/* Mobile drawer */}
      {open && (
        <div className="fixed inset-0 z-50 md:hidden" role="dialog" aria-modal="true">
          <button
            type="button"
            aria-label="Close navigation"
            onClick={() => setOpen(false)}
            className="absolute inset-0 h-full w-full bg-black/70 backdrop-blur-sm"
          />
          <div
            ref={drawerRef}
            className="sidebar-glass absolute inset-y-0 left-0 flex w-72 max-w-[85vw] flex-col"
          >
            <div className="flex items-center justify-between px-5 pb-6 pt-6">
              <BrandLockup href="/dashboard" onClick={() => setOpen(false)} />
              <button
                ref={closeButtonRef}
                type="button"
                onClick={() => setOpen(false)}
                aria-label="Close navigation"
                className="rounded-lg p-1.5 text-white/60 transition hover:bg-white/5 hover:text-white"
              >
                <IconClose className="h-5 w-5" />
              </button>
            </div>
            <DashboardNav isAdmin={isAdmin} onNavigate={() => setOpen(false)} />
            {account}
          </div>
        </div>
      )}
    </div>
  )
}

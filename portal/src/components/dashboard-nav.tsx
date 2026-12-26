'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import {
  IconDiscover,
  IconIdentify,
  IconKey,
  IconOverview,
  IconShield,
} from './icons'

// Dashboard navigation. "Connection" is what exists today; "Network"
// is where the product grows — Discover (public playlist directory)
// and Identify ("what song is this") are planned sections and carry
// the coming-soon chip until their features land.
const CONNECTION = [
  { href: '/dashboard', label: 'Overview', icon: IconOverview, exact: true },
  { href: '/dashboard/keys', label: 'API Keys', icon: IconKey, exact: false },
]

const NETWORK = [
  { href: '/dashboard/discover', label: 'Discover', icon: IconDiscover, soon: true },
  { href: '/dashboard/identify', label: 'Identify', icon: IconIdentify, soon: true },
]

export function DashboardNav({
  isAdmin,
  onNavigate,
}: {
  isAdmin: boolean
  onNavigate?: () => void
}) {
  const pathname = usePathname()
  const isActive = (href: string, exact: boolean) => {
    if (!pathname) return false
    return exact
      ? pathname === href
      : pathname === href || pathname.startsWith(`${href}/`)
  }

  return (
    <nav className="flex-1 space-y-6 overflow-y-auto px-3">
      <div>
        <p className="px-3 pb-2 text-[10px] font-semibold uppercase tracking-[0.16em] text-white/30">
          Connection
        </p>
        <div className="space-y-1">
          {CONNECTION.map((item) => (
            <Link
              key={item.href}
              href={item.href}
              onClick={onNavigate}
              className={`nav-item ${isActive(item.href, item.exact) ? 'nav-item-active' : ''}`}
            >
              <item.icon className="h-[18px] w-[18px] shrink-0" />
              {item.label}
            </Link>
          ))}
        </div>
      </div>

      <div>
        <p className="px-3 pb-2 text-[10px] font-semibold uppercase tracking-[0.16em] text-white/30">
          Network
        </p>
        <div className="space-y-1">
          {NETWORK.map((item) => (
            <Link
              key={item.href}
              href={item.href}
              onClick={onNavigate}
              className={`nav-item ${isActive(item.href, false) ? 'nav-item-active' : ''}`}
            >
              <item.icon className="h-[18px] w-[18px] shrink-0" />
              <span className="flex-1">{item.label}</span>
              {item.soon && <span className="chip-soon">Soon</span>}
            </Link>
          ))}
        </div>
      </div>

      {isAdmin && (
        <div>
          <p className="px-3 pb-2 text-[10px] font-semibold uppercase tracking-[0.16em] text-white/30">
            Operator
          </p>
          <Link
            href="/admin"
            onClick={onNavigate}
            className="nav-item border-amber-400/20 bg-amber-400/10 font-medium text-amber-200 hover:bg-amber-400/20 hover:text-amber-100"
          >
            <IconShield className="h-[18px] w-[18px] shrink-0" />
            Admin
          </Link>
        </div>
      )}
    </nav>
  )
}

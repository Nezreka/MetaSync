// Small stroke icon set for the portal UI (24×24, currentColor).
// Hand-drawn in the Lucide geometric style so the portal needs no icon
// dependency; keep new icons to simple paths at stroke-width 1.8.

interface IconProps {
  className?: string
}

function base(path: React.ReactNode) {
  return function Icon({ className = 'h-5 w-5' }: IconProps) {
    return (
      <svg
        className={className}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        {path}
      </svg>
    )
  }
}

export const IconOverview = base(
  <>
    <rect x="3" y="3" width="7" height="9" rx="1.5" />
    <rect x="14" y="3" width="7" height="5" rx="1.5" />
    <rect x="14" y="12" width="7" height="9" rx="1.5" />
    <rect x="3" y="16" width="7" height="5" rx="1.5" />
  </>
)

export const IconKey = base(
  <>
    <circle cx="8" cy="15" r="4.5" />
    <path d="M11.2 11.8 20 3" />
    <path d="M15.5 7.5 18.5 10.5" />
    <path d="M13 10 16 13" />
  </>
)

export const IconDiscover = base(
  <>
    <circle cx="12" cy="12" r="9" />
    <path d="M15.5 8.5 13.6 13.6 8.5 15.5 10.4 10.4Z" />
  </>
)

export const IconIdentify = base(
  <>
    <path d="M4 10v4" />
    <path d="M8 7v10" />
    <path d="M12 4v16" />
    <path d="M16 8v8" />
    <path d="M20 11v2" />
  </>
)

export const IconShield = base(
  <>
    <path d="M12 3 19 5.8v5.4c0 4.4-2.9 7.4-7 9.3-4.1-1.9-7-4.9-7-9.3V5.8Z" />
    <path d="m9 11.6 2.1 2.1 4-4.2" />
  </>
)

export const IconSignOut = base(
  <>
    <path d="M9 21H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3" />
    <path d="m16 17 5-5-5-5" />
    <path d="M21 12H9" />
  </>
)

export const IconMenu = base(
  <>
    <path d="M4 7h16" />
    <path d="M4 12h16" />
    <path d="M4 17h16" />
  </>
)

export const IconClose = base(
  <>
    <path d="M6 6l12 12" />
    <path d="M18 6 6 18" />
  </>
)

export const IconArrowRight = base(
  <>
    <path d="M4 12h16" />
    <path d="m14 6 6 6-6 6" />
  </>
)

export const IconChart = base(
  <>
    <path d="M4 20h16" />
    <path d="M7 20v-6" />
    <path d="M12 20V6" />
    <path d="M17 20v-9" />
  </>
)

export const IconGlobe = base(
  <>
    <circle cx="12" cy="12" r="9" />
    <path d="M3 12h18" />
    <path d="M12 3c2.5 2.6 3.9 5.7 3.9 9s-1.4 6.4-3.9 9c-2.5-2.6-3.9-5.7-3.9-9S9.5 5.6 12 3Z" />
  </>
)

export const IconCheck = base(<path d="m4 12.5 5.5 5.5L20 6.5" />)

export const IconClock = base(
  <>
    <circle cx="12" cy="12" r="9" />
    <path d="M12 7v5l3.5 2" />
  </>
)

export const IconAlert = base(
  <>
    <path d="M12 4 2.8 20h18.4Z" />
    <path d="M12 10v4.5" />
    <path d="M12 17.4h.01" />
  </>
)

export const IconLock = base(
  <>
    <rect x="5" y="11" width="14" height="9" rx="2" />
    <path d="M8 11V7a4 4 0 0 1 8 0v4" />
  </>
)

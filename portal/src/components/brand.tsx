import Link from 'next/link'

// The MetaSync brand lockup: an equalizer mark (music, in the SoulSync
// accent gradient) + wordmark. The bars nod at audio without copying
// the SoulSync note; colors are the shared theme tokens (#1ed760 →
// #1db954, dark ink #04160b like .btn-primary's on-accent text).
export function BrandMark({ size = 34 }: { size?: number }) {
  return (
    <span
      className="inline-flex shrink-0 items-center justify-center rounded-[10px]"
      style={{
        width: size,
        height: size,
        background: 'linear-gradient(135deg, #1ed760, #1db954)',
        boxShadow: '0 6px 18px rgba(29, 185, 84, 0.35)',
      }}
      aria-hidden="true"
    >
      <svg
        viewBox="0 0 24 24"
        width={size * 0.62}
        height={size * 0.62}
        fill="#04160b"
        aria-hidden="true"
      >
        <rect x="4" y="10" width="3" height="7" rx="1.5" />
        <rect x="10.5" y="5" width="3" height="14" rx="1.5" />
        <rect x="17" y="8.5" width="3" height="9" rx="1.5" />
      </svg>
    </span>
  )
}

export function BrandLockup({
  href = '/',
  sub = 'SIN network portal',
  onClick,
}: {
  href?: string
  sub?: string | null
  onClick?: () => void
}) {
  return (
    <Link href={href} onClick={onClick} className="group inline-flex items-center gap-3">
      <BrandMark />
      <span className="leading-tight">
        <span className="block text-[17px] font-semibold tracking-tight text-white transition group-hover:text-white/85">
          MetaSync
        </span>
        {sub && (
          <span className="block text-[11px] font-medium uppercase tracking-[0.14em] text-white/40">
            {sub}
          </span>
        )}
      </span>
    </Link>
  )
}

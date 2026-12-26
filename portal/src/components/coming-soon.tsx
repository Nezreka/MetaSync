import Link from 'next/link'
import { IconArrowRight, IconCheck } from './icons'

// Placeholder for a planned dashboard section (Discover, Identify).
// Honest by construction: it says what is planned, in future tense,
// and shows no data, no fake content, and no controls that pretend to
// work. When the feature lands, the page replaces this component.
export function ComingSoon({
  icon,
  title,
  intro,
  planned,
}: {
  icon: React.ReactNode
  title: string
  intro: string
  planned: string[]
}) {
  return (
    <div className="rise mx-auto w-full max-w-3xl px-4 py-10 sm:px-6 lg:px-10">
      <div className="flex flex-col items-center pt-6 text-center">
        <span className="card-glass inline-flex h-16 w-16 items-center justify-center text-amber-300">
          {icon}
        </span>
        <p className="mt-6">
          <span className="chip-soon">Coming soon</span>
        </p>
        <h1 className="mt-3 text-3xl font-semibold tracking-tight text-white">{title}</h1>
        <p className="mt-3 max-w-xl text-[15px] leading-relaxed text-white/55">{intro}</p>
      </div>

      <div className="card-glass mt-10 p-6">
        <h2 className="kicker">What&apos;s planned</h2>
        <ul className="mt-4 space-y-3">
          {planned.map((item) => (
            <li key={item} className="flex gap-3 text-sm leading-relaxed text-white/65">
              <IconCheck className="mt-0.5 h-4 w-4 shrink-0 text-[#1ed760]" />
              {item}
            </li>
          ))}
        </ul>
      </div>

      <p className="mt-6 text-center text-sm leading-relaxed text-white/40">
        When {title} lands, it will appear right here — it runs on the same
        pool connection as your keys, so there will be nothing new to set up.
      </p>
      <div className="mt-5 text-center">
        <Link
          href="/dashboard"
          className="btn-ghost inline-flex items-center gap-2 px-4 py-2 text-sm font-medium"
        >
          Back to overview
          <IconArrowRight className="h-4 w-4" />
        </Link>
      </div>
    </div>
  )
}

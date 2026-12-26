// Shared dashboard page header: kicker, title, description, optional
// actions on the right. Keeps every dashboard page on the same rhythm.
export function PageHeader({
  kicker,
  title,
  description,
  children,
}: {
  kicker: string
  title: string
  description?: React.ReactNode
  children?: React.ReactNode
}) {
  return (
    <div className="mb-8 flex flex-wrap items-start justify-between gap-4">
      <div className="min-w-0 max-w-2xl">
        <p className="kicker">{kicker}</p>
        <h1 className="mt-2 text-[28px] font-semibold leading-tight tracking-tight text-white">
          {title}
        </h1>
        {description && (
          <p className="mt-2 text-sm leading-relaxed text-white/50">{description}</p>
        )}
      </div>
      {children && <div className="flex shrink-0 items-center gap-2">{children}</div>}
    </div>
  )
}

'use client'

import { useState } from 'react'
import { adminAllowAgainAction, adminDismissReportsAction, adminRemoveReportedAction } from './actions'

function useBusy() {
  const [busy, setBusy] = useState(false)
  const run = async (work: () => Promise<void>) => {
    setBusy(true)
    try {
      await work()
    } finally {
      setBusy(false)
    }
  }
  return { busy, run }
}

export function ReportButtons({
  thing,
  name,
  reportIds,
}: {
  thing: 'profile' | 'playlist'
  name: string
  reportIds: string[]
}) {
  const { busy, run } = useBusy()
  const lost =
    thing === 'profile'
      ? 'The profile, its friends and its waiting messages are deleted, and it cannot be published again until you allow it.'
      : 'The playlist leaves the catalog and cannot be published again until you allow it.'
  return (
    <span className="flex shrink-0 gap-2">
      <button
        type="button"
        disabled={busy}
        onClick={() => void run(() => adminDismissReportsAction(reportIds))}
        className="btn-ghost px-3 py-1 text-xs font-medium"
      >
        Dismiss
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={() => {
          if (window.confirm(`Remove ${name}?\n\n${lost}`))
            void run(() => adminRemoveReportedAction(reportIds[0]!))
        }}
        className="btn-danger px-3 py-1 text-xs font-medium"
      >
        {busy ? 'Working…' : `Remove ${thing}`}
      </button>
    </span>
  )
}

export function AllowAgainButton({ takedownKey, label }: { takedownKey: string; label: string }) {
  const { busy, run } = useBusy()
  return (
    <button
      type="button"
      disabled={busy}
      onClick={() => {
        if (window.confirm(`Allow ${label} again?\n\nTheir SoulSync can publish it again, usually within a day.`))
          void run(() => adminAllowAgainAction(takedownKey))
      }}
      className="btn-ghost px-3 py-1 text-xs font-medium"
    >
      {busy ? 'Working…' : 'Allow again'}
    </button>
  )
}

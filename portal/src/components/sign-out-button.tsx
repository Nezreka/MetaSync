import { signOut } from '@/auth'
import { IconSignOut } from './icons'

// Server component so the sign-out action stays a server action; used
// by both the desktop sidebar and the mobile drawer.
export function SignOutButton() {
  return (
    <form
      action={async () => {
        'use server'
        await signOut({ redirectTo: '/' })
      }}
    >
      <button
        type="submit"
        className="btn-ghost inline-flex items-center gap-2 px-3 py-1.5 text-xs font-medium"
      >
        <IconSignOut className="h-3.5 w-3.5" />
        Sign out
      </button>
    </form>
  )
}

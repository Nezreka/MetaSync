import { redirect } from 'next/navigation'
import { auth } from '@/auth'
import { DashboardShell } from '@/components/dashboard-shell'
import { SignOutButton } from '@/components/sign-out-button'

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode
}) {
  const session = await auth()
  if (!session?.user) redirect('/login')

  const user = session.user

  return (
    <div className="min-h-screen text-white">
      <DashboardShell
        name={user.name ?? ''}
        email={user.email ?? ''}
        isAdmin={user.role === 'admin'}
        signOut={<SignOutButton />}
      >
        {children}
      </DashboardShell>
    </div>
  )
}

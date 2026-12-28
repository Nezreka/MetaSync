import type { Metadata } from 'next'
import './globals.css'

export const metadata: Metadata = {
  title: 'MetaSync — the SoulSync network portal',
  description:
    'Sign in to get your personal MetaSync API key for the SIN pool: anonymous community signals, global playlists and discovery for your SoulSync.',
}

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  )
}

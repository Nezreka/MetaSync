import { ComingSoon } from '@/components/coming-soon'
import { IconDiscover } from '@/components/icons'

export const metadata = { title: 'Discover — MetaSync Portal' }

// Planned section: the public-playlist directory. Placeholder only —
// the directory itself is a future build; nothing here queries or
// displays playlist data.
export default function DiscoverPage() {
  return (
    <ComingSoon
      icon={<IconDiscover className="h-8 w-8" />}
      title="Discover"
      intro="A directory of public playlists published by SoulSync servers across the SIN network — playlists their owners chose to share, listed for everyone connected."
      planned={[
        'You will be able to publish a playlist from your SoulSync and have it listed here for the whole network.',
        'You will be able to browse and search what other servers are sharing.',
        'Following a playlist will keep your copy in step with the original as it changes.',
        'Mirroring a playlist will pull its tracks into your own library through your own sources — the sharer only ever publishes the list.',
      ]}
    />
  )
}

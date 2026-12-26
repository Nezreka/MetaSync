import { ComingSoon } from '@/components/coming-soon'
import { IconIdentify } from '@/components/icons'

export const metadata = { title: 'Identify — MetaSync Portal' }

// Planned section: "what song is this" — song identification served by
// the network (the SoulSync Hear concept, landing in MetaSync after
// Discover). Placeholder only; nothing here listens or matches.
export default function IdentifyPage() {
  return (
    <ComingSoon
      icon={<IconIdentify className="h-8 w-8" />}
      title="Identify"
      intro="“What song is this?” — asked of the network. A few seconds of a song playing nearby, matched against the libraries of SIN's connected nodes and named for you."
      planned={[
        'You will be able to ask while a song is playing — in a café, on the radio, anywhere.',
        "Connected nodes will match the sound against their own libraries; the network answers with the song and the artist.",
        'A match will offer to add the song to your own library through your SoulSync.',
        'Identify is being built on the same anonymous-by-design rules as the rest of SIN.',
      ]}
    />
  )
}

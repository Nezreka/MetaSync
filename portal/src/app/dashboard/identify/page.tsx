import { PageHeader } from '@/components/page-header'
import { IconIdentify } from '@/components/icons'

export const metadata = { title: 'Identify — MetaSync Portal' }

// Hear: "what song is this", answered by the network. This page is
// informational only — identification itself happens in the SoulSync
// app through your own node, never on this website, so there is
// nothing to operate here: no listening, no matching, no controls.
export default function IdentifyPage() {
  return (
    <div className="mx-auto w-full max-w-3xl px-4 py-10 sm:px-6 lg:px-10">
      <PageHeader
        kicker="Identify"
        title="What song is this?"
        description="Hear is song identification that runs on the MetaSync network instead of a central database. You tap one button in the SoulSync app while a song is playing; your own server turns a few seconds of sound into a compact set of fingerprint hashes — the audio itself never leaves your setup — and asks the network. Nodes that hold a matching track in their own libraries answer, and the answers are merged: agreement between independent libraries is what makes a match, a single node's report is only ever shown as likely."
      />

      <div className="card-glass space-y-4 p-6 text-sm leading-relaxed text-white/65">
        <p className="flex gap-3">
          <IconIdentify className="mt-0.5 h-5 w-5 shrink-0 text-amber-300" />
          <span>
            <strong className="text-white">Where it runs:</strong> in the SoulSync app, through
            your own MetaSync node. Your library is checked first; the network is only asked
            when your own library has no strong match, and only when you have turned network
            asks on.
          </span>
        </p>
        <p>
          <strong className="text-white">Availability:</strong> Hear is rolling out with the
          SoulSync app and node updates. It is not available in this portal, and there is
          nothing to enable here — when your app and node are on a version that includes it,
          the button appears in the app and the fingerprint storage settings appear in your
          node&apos;s own interface.
        </p>
        <p>
          <strong className="text-white">Privacy, plainly:</strong> a network ask tells other
          nodes that someone is hearing a song right now. That is why local matching comes
          first and network asks are a separate, explicit setting — the same
          anonymous-by-design rules as the rest of MetaSync apply to the answers.
        </p>
      </div>
    </div>
  )
}

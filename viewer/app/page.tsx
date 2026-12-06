import Link from 'next/link';
import { getInfo, getSample, getStats, getTokens } from '@/lib/recall';
import { ago, mb, num, projectLink } from '@/lib/format';
import { Activity, Spectrum } from '@/components/Charts';
import { ObsList } from '@/components/ObsRow';

export default function Overview() {
  const s = getStats();
  const sample = getSample();
  const top = s.projects[0];
  const t = getTokens();
  const info = getInfo();
  const day = (ms: number) => new Date(ms).toLocaleDateString('en', { month: 'short', day: 'numeric', year: 'numeric' });
  const tokenCards = [
    ['Memory size', `~${num(t.memory)}`, 'tokens of observations and summaries, estimated'],
    ['Per session', `≤ ${num(info.contextTokens)}`, 'tokens injected when a session starts'],
    ['Compression', t.runs ? num(t.input + t.output) : '–',
      t.runs ? `tokens over ${t.runs} runs (${num(t.input)} in, ${num(t.output)} out${t.cost ? `, ${t.cost.toFixed(2)}` : ''})` : 'tokens spent; counted from v1.1 on'],
    ['Tool output', t.runs ? `${num(t.raw)} → ${num(t.output)}` : '–',
      t.runs && t.output ? `tokens, ${Math.max(1, Math.round(t.raw / t.output))}× smaller as memory` : 'raw tokens turned into memory'],
  ] as const;
  return (
    <>
      <section className="mb-10 rounded-2xl border border-line bg-panel p-6">
        <p className="label">Welcome back</p>
        <h1 className="mt-1 font-display text-2xl font-semibold tracking-tight">
          {s.observations ? <>Recall has kept <span className="text-accent">{num(s.observations)}</span> memories across {s.projects.length} projects</> : 'Recall is ready'}
        </h1>
        <p className="mt-2 max-w-2xl text-sm leading-relaxed text-muted">
          {s.first
            ? <>Memory goes back to {day(s.first)}{top && <>. Latest work: <Link href={projectLink(top.project)} className="font-medium text-ink hover:underline">{top.project}</Link> <span suppressHydrationWarning>{ago(top.last)}</span></>}.</>
            : 'Start a Claude Code session in any folder; what happens there shows up here.'}
          {' '}Every new session in a folder starts with its project&apos;s memory, and the session start message links that project&apos;s page.
        </p>
        <dl className="mt-5 flex flex-wrap gap-x-8 gap-y-3 text-sm">
          {([
            ['Version', `v${info.version}`],
            ['Capture', info.enabled ? 'on' : 'off'],
            ['Model', info.model],
            ['Database', `${mb(info.size)}`],
          ] as const).map(([k, v]) => (
            <div key={k}><dt className="label">{k}</dt><dd className={`mt-0.5 font-medium ${k === 'Capture' && v === 'off' ? 'text-accent' : ''}`}>{v}</dd></div>
          ))}
        </dl>
      </section>

      <p className="label">What Recall remembers</p>
      <div className="mt-2 flex flex-wrap items-end gap-x-12 gap-y-6">
        <div>
          <div className="font-display text-7xl font-bold leading-none tracking-tight tabular-nums">{s.observations}</div>
          <p className="mt-2 text-sm text-muted">
            observations{top && <> across {s.projects.length} projects, latest in <b className="text-ink">{top.project}</b> {ago(top.last)}</>}
          </p>
        </div>
        {([['Sessions', s.sessions], ['Summaries', s.summaries], ['Pending', s.pending]] as const).map(([k, v]) => (
          <div key={k}>
            <div className={`font-display text-3xl font-semibold tabular-nums ${k === 'Pending' && v > 0 ? 'text-accent' : ''}`}>{v}</div>
            <p className="text-sm text-muted">{k === 'Pending' ? 'events awaiting compression' : k.toLowerCase()}</p>
          </div>
        ))}
      </div>

      <div className="mt-8"><Spectrum items={sample} className="h-3" /></div>

      <section className="mt-10">
        <h2 className="mb-3 font-display text-lg font-semibold">Tokens</h2>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {tokenCards.map(([k, v, note]) => (
            <div key={k} className="rounded-xl border border-line bg-panel p-4">
              <p className="label">{k}</p>
              <p className="mt-1 font-display text-2xl font-semibold tabular-nums">{v}</p>
              <p className="mt-1 text-xs leading-snug text-muted">{note}</p>
            </div>
          ))}
        </div>
      </section>

      <section className="mt-10 rounded-xl border border-line bg-panel p-5">
        <h2 className="mb-4 font-display text-lg font-semibold">Activity, last 30 days</h2>
        <Activity items={sample} />
      </section>

      <section className="mt-10">
        <h2 className="mb-2 font-display text-lg font-semibold">Projects</h2>
        <table className="w-full text-sm">
          <thead><tr className="label border-b border-line text-left">
            <th className="py-2 font-semibold">Project</th><th className="w-40 py-2 font-semibold max-sm:hidden">Mix</th>
            <th className="py-2 text-right font-semibold">Observations</th><th className="py-2 text-right font-semibold">Last activity</th>
          </tr></thead>
          <tbody>
            {s.projects.map((p) => (
              <tr key={p.project} className="border-b border-line">
                <td className="py-3"><Link href={projectLink(p.project)} className="font-medium hover:underline">{p.project}</Link></td>
                <td className="max-sm:hidden"><Spectrum items={sample.filter((o) => o.project === p.project)} /></td>
                <td className="text-right tabular-nums">{p.observations}</td>
                <td className="text-right text-muted tabular-nums"><span suppressHydrationWarning>{ago(p.last)}</span></td>
              </tr>
            ))}
            {!s.projects.length && <tr><td colSpan={4} className="py-8 text-center text-muted">Nothing recorded yet.</td></tr>}
          </tbody>
        </table>
      </section>

      <section className="mt-10">
        <div className="mb-1 flex items-baseline justify-between">
          <h2 className="font-display text-lg font-semibold">Latest</h2>
          <Link href="/feed" className="text-sm text-accent hover:underline">Open feed</Link>
        </div>
        <ObsList items={sample.slice(0, 5)} empty="Nothing recorded yet." />
      </section>
    </>
  );
}

export type Mode = 'code' | 'live' | 'plain';

const TABS: { key: Mode; title: string; sub: string }[] = [
  { key: 'code', title: 'File + code', sub: '2 things' },
  { key: 'live', title: 'Live code', sub: 'via server · beta' },
  { key: 'plain', title: 'Plain file', sub: 'same computer' },
];

/** The send modes, named after what has to be carried to the other browser. */
export function ModeTabs({ mode, live, onPick }: { mode: Mode; live: boolean; onPick: (m: Mode) => void }) {
  return (
    <div className="tabs">
      {TABS.filter((t) => live || t.key !== 'live').map((t) => (
        <button
          key={t.key}
          className={`tab ${mode === t.key ? 'on' : ''}`}
          aria-pressed={mode === t.key}
          onClick={() => onPick(t.key)}
          data-testid={`mode-${t.key}`}
        >
          {t.title}
          <small>{t.sub}</small>
        </button>
      ))}
    </div>
  );
}

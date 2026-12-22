import { Arrow, Diagram, Lines, wrap } from "@/components/v34/ui/diagram";
import d from "@/components/v34/ui/diagram.module.css";
import { LIFECYCLE } from "./platform-content";

/*
  The two drawings of /platform. Drawn for this page only. The lifecycle drawing reads its step
  titles and phases from the content file, so it cannot drift from the list under it; the second
  drawing is a before and after, and the caption under each says the same in a sentence. There is
  no figure in either drawing.
*/

type Group = { phase: string; from: number; to: number };

/** Consecutive steps that share a phase, in order. */
function phases(): Group[] {
  const groups: Group[] = [];
  LIFECYCLE.steps.forEach((step, index) => {
    const last = groups.at(-1);
    if (last && last.phase === step.phase) last.to = index;
    else groups.push({ phase: step.phase, from: index, to: index });
  });
  return groups;
}

/** The lifecycle as one row of steps under their phase names. */
export function LifecycleArt() {
  const steps = LIFECYCLE.steps;
  const groups = phases();
  const label = `The lifecycle, in order: ${groups.map((g) => `${g.phase}: ${steps.slice(g.from, g.to + 1).map((step) => step.title).join(", ")}`).join(". ")}.`;
  const last = steps.length - 1;

  /* Narrow: one column; a phase name sits above the first step of its group. */
  let cursor = 20;
  const column = steps.map((step, index) => {
    const group = groups.find((g) => g.from === index);
    if (group) cursor += index === 0 ? 24 : 12;
    const y = cursor;
    cursor += 52 + 38;
    return { step, index, y, phase: group?.phase };
  });

  return (
    <Diagram
      label={label}
      wide={{
        width: 960,
        height: 220,
        children: (
          <>
            {steps.map((step, index) => {
              const x = index * 200;
              return (
                <g key={step.title}>
                  <rect className={index === last ? d.key : d.node} x={x + 1} y={20} width={158} height={92} rx={8} />
                  <Lines x={x + 18} y={60} step={28} lines={wrap(step.title, 10)} className={d.title} />
                  {index < last ? <Arrow x1={x + 168} y1={66} x2={x + 192} y2={66} /> : null}
                </g>
              );
            })}
            {groups.map((g) => (
              <g key={g.phase + g.from}>
                <path className={d.rule} d={`M${g.from * 200 + 1} 140H${g.to * 200 + 159}`} />
                <text className={d.tag} x={g.from * 200 + 1} y={176}>{g.phase}</text>
              </g>
            ))}
          </>
        ),
      }}
      narrow={{
        width: 360,
        height: cursor - 38 + 24,
        children: (
          <>
            {column.map(({ step, index, y, phase }) => (
              <g key={step.title}>
                {phase ? <text className={d.tag} x={64} y={y - 10}>{phase}</text> : null}
                <rect className={index === last ? d.key : d.node} x={20} y={y} width={320} height={52} rx={8} />
                <text className={d.title} x={40} y={y + 34}>{step.title}</text>
                {index < last ? <Arrow x1={44} y1={y + 58} x2={44} y2={y + 84} /> : null}
              </g>
            ))}
          </>
        ),
      }}
    />
  );
}

/** A small World: four points joined, as the company drawing draws one. */
function World({ x, y, r }: { x: number; y: number; r: number }) {
  const k = r / 46;
  const p = [
    [x - 16 * k, y - 14 * k],
    [x + 18 * k, y - 20 * k],
    [x + 8 * k, y + 20 * k],
    [x - 22 * k, y + 12 * k],
  ] as const;
  return (
    <g>
      <circle className={d.key} cx={x} cy={y} r={r} />
      <path className={d.rule} d={`M${p[0][0]} ${p[0][1]}L${p[1][0]} ${p[1][1]}L${p[2][0]} ${p[2][1]}L${p[3][0]} ${p[3][1]}Z`} />
      {p.map(([cx, cy]) => (
        <circle key={`${cx}-${cy}`} className={d.dot} cx={cx} cy={cy} r={4.5 * k + 1} />
      ))}
    </g>
  );
}

const BEFORE = "A prompt full of files";
const AFTER = "The matching regions";
const AFTER_NOTE = "Each with its source version, page and box";

/** Before and after: every file pasted into a prompt, and only the regions that match. */
export function ContextArt() {
  const label = `Before: a prompt full of files. After: the matching regions from the World, each with its source version, page and box.`;
  return (
    <Diagram
      label={label}
      wide={{
        width: 960,
        height: 350,
        children: (
          <>
            <rect className={d.node} x={20} y={20} width={440} height={310} rx={12} />
            <text className={d.tag} x={44} y={58}>Before</text>
            <text className={d.title} x={44} y={94}>{BEFORE}</text>
            {[0, 1, 2].flatMap((col) => [0, 1].map((row) => (
              <rect key={`${col}-${row}`} className={d.node} x={44 + col * 68} y={126 + row * 84} width={52} height={68} rx={4} />
            )))}
            <Arrow x1={248} y1={196} x2={282} y2={196} />
            <rect className={d.node} x={292} y={126} width={140} height={152} rx={6} />
            {[0, 1, 2, 3, 4, 5, 6].map((line) => (
              <path key={line} className={d.ghost} d={`M308 ${148 + line * 18}h${line % 3 === 2 ? 70 : 108}`} />
            ))}

            <rect className={d.key} x={500} y={20} width={440} height={310} rx={12} />
            <text className={d.tag} x={524} y={58}>After</text>
            <text className={d.title} x={524} y={94}>{AFTER}</text>
            <World x={580} y={196} r={46} />
            <Arrow x1={632} y1={196} x2={664} y2={196} />
            {[0, 1, 2].map((row) => (
              <g key={row}>
                <rect className={d.mark} x={674} y={126 + row * 52} width={234} height={40} rx={6} />
                <path className={d.ghost} d={`M690 ${146 + row * 52}h${row === 1 ? 120 : 160}`} />
              </g>
            ))}
            <Lines x={524} y={288} step={22} lines={wrap(AFTER_NOTE, 30)} className={d.sub} />
          </>
        ),
      }}
      narrow={{
        width: 360,
        height: 590,
        children: (
          <>
            <rect className={d.node} x={20} y={20} width={320} height={216} rx={12} />
            <text className={d.tag} x={40} y={54}>Before</text>
            <text className={d.title} x={40} y={88}>{BEFORE}</text>
            {[0, 1, 2].flatMap((col) => [0, 1].map((row) => (
              <rect key={`${col}-${row}`} className={d.node} x={40 + col * 56} y={110 + row * 56} width={44} height={46} rx={4} />
            )))}
            <Arrow x1={210} y1={156} x2={236} y2={156} />
            <rect className={d.node} x={244} y={110} width={80} height={102} rx={6} />
            {[0, 1, 2, 3, 4].map((line) => (
              <path key={line} className={d.ghost} d={`M256 ${130 + line * 18}h${line % 3 === 2 ? 32 : 56}`} />
            ))}

            <rect className={d.key} x={20} y={256} width={320} height={314} rx={12} />
            <text className={d.tag} x={40} y={290}>After</text>
            <text className={d.title} x={40} y={324}>{AFTER}</text>
            <World x={82} y={420} r={36} />
            <Arrow x1={126} y1={420} x2={154} y2={420} />
            {[0, 1, 2].map((row) => (
              <g key={row}>
                <rect className={d.mark} x={162} y={366 + row * 52} width={162} height={40} rx={6} />
                <path className={d.ghost} d={`M176 ${386 + row * 52}h${row === 1 ? 84 : 110}`} />
              </g>
            ))}
            <Lines x={40} y={532} step={24} lines={wrap(AFTER_NOTE, 30)} className={d.sub} />
          </>
        ),
      }}
    />
  );
}

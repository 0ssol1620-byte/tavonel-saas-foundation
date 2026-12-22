import { Arrow, Diagram, Lines, wrap } from "@/components/v34/ui/diagram";
import d from "@/components/v34/ui/diagram.module.css";
import { REGION, STAGES } from "./compiler-content";

/*
  The two drawings of /compiler. Drawn for this page only; the words in them are the page's own
  (the stage titles and the four things a region carries come from the content file), and the
  caption under each drawing says the same in a sentence. There is no figure in either drawing.
*/

/** What each stage hands to the next one, in the order of STAGES.items. */
const HANDS_ON = ["A PDF", "Paragraphs with page and box", "Objects, claims and relationships", "Package verifier"] as const;

/** The four stages as one row, each with what it hands on. */
export function StagesArt() {
  const titles = STAGES.items.map((item) => item.title);
  const label = `${titles.join(", then ")}. ${titles.map((title, index) => `${title} hands on: ${HANDS_ON[index]}`).join("; ")}.`;
  return (
    <Diagram
      label={label}
      wide={{
        width: 960,
        height: 210,
        children: (
          <>
            {titles.map((title, index) => {
              const x = index * 252;
              return (
                <g key={title}>
                  <rect className={index === titles.length - 1 ? d.key : d.node} x={x + 1} y={30} width={202} height={76} rx={8} />
                  <text className={d.title} x={x + 24} y={77}>{title}</text>
                  <Lines x={x + 2} y={146} step={24} lines={wrap(HANDS_ON[index]!, 22)} className={d.sub} />
                  {index < titles.length - 1 ? <Arrow x1={x + 212} y1={68} x2={x + 244} y2={68} /> : null}
                </g>
              );
            })}
          </>
        ),
      }}
      narrow={{
        width: 360,
        height: 20 + (titles.length - 1) * 118 + 56 + 60,
        children: (
          <>
            {titles.map((title, index) => {
              const y = 20 + index * 118;
              return (
                <g key={title}>
                  <rect className={index === titles.length - 1 ? d.key : d.node} x={20} y={y} width={320} height={56} rx={8} />
                  <text className={d.title} x={40} y={y + 36}>{title}</text>
                  {index < titles.length - 1 ? (
                    <>
                      <Arrow x1={44} y1={y + 62} x2={44} y2={y + 112} />
                      <Lines x={64} y={y + 82} step={24} lines={wrap(HANDS_ON[index]!, 28)} className={d.sub} />
                    </>
                  ) : (
                    <Lines x={20} y={y + 88} step={24} lines={wrap(HANDS_ON[index]!, 28)} className={d.sub} />
                  )}
                </g>
              );
            })}
          </>
        ),
      }}
    />
  );
}

const lineWidths = [220, 300, 256, 288, 180] as const;
const terms = REGION.items.map((item) => item.term);

/** Before and after: text that lost its place, and a region that keeps its address. */
export function RegionArt() {
  const label = `Before: text from a file, where it came from is lost. After compile: a region that keeps ${terms.map((term) => term.toLowerCase()).join(", ")}.`;
  const pageLines = [108, 124, 206, 222, 238] as const;
  return (
    <Diagram
      label={label}
      wide={{
        width: 960,
        height: 320,
        children: (
          <>
            <rect className={d.node} x={20} y={20} width={380} height={280} rx={12} />
            <text className={d.tag} x={44} y={58}>Before</text>
            <text className={d.title} x={44} y={98}>Text from a file</text>
            {lineWidths.map((width, index) => (
              <path key={width} className={d.ghost} d={`M44 ${134 + index * 26}h${width}`} />
            ))}
            <text className={d.sub} x={44} y={284}>Where it came from is lost</text>

            <Arrow x1={414} y1={160} x2={546} y2={160} />
            <text className={d.sub} x={480} y={140} textAnchor="middle">Compile</text>

            <rect className={d.key} x={560} y={20} width={380} height={280} rx={12} />
            <text className={d.tag} x={584} y={58}>After</text>
            <rect className={d.node} x={584} y={84} width={110} height={190} rx={6} />
            {pageLines.map((y) => (
              <path key={y} className={d.ghost} d={`M600 ${y}h78`} />
            ))}
            <rect className={d.mark} x={596} y={142} width={86} height={50} rx={4} />
            <path className={d.ghost} d="M606 158h66M606 176h48" />
            <Arrow x1={682} y1={167} x2={716} y2={167} />
            <rect className={d.node} x={722} y={84} width={198} height={190} rx={8} />
            {terms.map((term, index) => (
              <g key={term}>
                <text className={d.term} x={740} y={118 + index * 46}>{term}</text>
                {index < terms.length - 1 ? <path className={d.rule} d={`M740 ${130 + index * 46}h162`} /> : null}
              </g>
            ))}
          </>
        ),
      }}
      narrow={{
        width: 360,
        height: 520,
        children: (
          <>
            <rect className={d.node} x={20} y={20} width={320} height={150} rx={12} />
            <text className={d.tag} x={40} y={54}>Before</text>
            <text className={d.title} x={40} y={86}>Text from a file</text>
            {lineWidths.slice(0, 2).map((width, index) => (
              <path key={width} className={d.ghost} d={`M40 ${108 + index * 22}h${Math.min(width, 280)}`} />
            ))}
            <text className={d.sub} x={40} y={156}>Where it came from is lost</text>

            <Arrow x1={44} y1={178} x2={44} y2={236} />
            <text className={d.sub} x={64} y={214}>Compile</text>

            <rect className={d.key} x={20} y={246} width={320} height={254} rx={12} />
            <text className={d.tag} x={40} y={280}>After</text>
            <rect className={d.node} x={40} y={298} width={84} height={182} rx={6} />
            {[322, 338, 424, 440, 456].map((y) => (
              <path key={y} className={d.ghost} d={`M54 ${y}h56`} />
            ))}
            <rect className={d.mark} x={50} y={362} width={64} height={46} rx={4} />
            <path className={d.ghost} d="M60 378h44M60 394h32" />
            <Arrow x1={114} y1={385} x2={144} y2={385} />
            <rect className={d.node} x={150} y={298} width={170} height={182} rx={8} />
            {terms.map((term, index) => (
              <g key={term}>
                <text className={d.term} x={166} y={332 + index * 42}>{term}</text>
                {index < terms.length - 1 ? <path className={d.rule} d={`M166 ${344 + index * 42}h138`} /> : null}
              </g>
            ))}
          </>
        ),
      }}
    />
  );
}

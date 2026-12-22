import { DIAGRAM, SOURCES, TRANSPORTS } from "./connect-content";
import s from "./connect.module.css";

/*
  The connection as one drawing: where sources come from, the one place a person decides, and the
  direction a client reads in. It is HTML and CSS so that its words stay at reading size on a phone.
  Every name in it is one the page already prints below, and it follows the same facts: a connector
  only when this deployment can connect it, the remote transport only while it is open, and the
  access gate only while the deployment's policy keeps it closed.
*/
export function ConnectTopology({ connectors, agentSources, clients, remoteOpen, gateClosed }: {
  connectors: readonly string[];
  agentSources: readonly string[];
  clients: readonly string[];
  remoteOpen: boolean;
  gateClosed: boolean;
}) {
  const transports = remoteOpen ? [TRANSPORTS.local[0], TRANSPORTS.remote[0]] : [TRANSPORTS.local[0]];
  const sources = [
    ...(connectors.length ? [{ name: DIAGRAM.connectors, items: connectors }] : []),
    { name: DIAGRAM.agent, items: agentSources },
  ];
  return (
    <figure className={s.topology} aria-label={DIAGRAM.label}>
      <div className={s.sourceColumn}>
        <ul className={s.sources}>
          {sources.map((source) => (
            <li key={source.name} className={s.node}>
              <b className={s.nodeName}>{source.name}</b>
              <span className={s.nodeDetail}>{source.items.join(", ")}</span>
            </li>
          ))}
        </ul>
        {gateClosed ? <p className={s.arranged}>{SOURCES.gate}</p> : null}
      </div>

      <ol className={s.pipeline}>
        {DIAGRAM.steps.map(([name, detail]) => (
          <li key={name} className={`${s.node} ${s.stage}`}>
            <b className={s.nodeName}>{name}</b>
            <span className={s.nodeDetail}>{detail}</span>
          </li>
        ))}
        <li className={`${s.node} ${s.stage} ${s.candidate}`}>
          <b className={s.nodeName}>{DIAGRAM.candidate}</b>
        </li>
        <li className={`${s.stage} ${s.approval}`}>{DIAGRAM.approval}</li>
        <li className={`${s.node} ${s.stage} ${s.active}`}>
          <b className={s.nodeName}>{DIAGRAM.active}</b>
        </li>
      </ol>

      <div className={s.readers}>
        <p className={s.direction}>{DIAGRAM.direction}</p>
        <ul className={s.transports}>
          {transports.map((transport) => <li key={transport} className={s.transport}>{transport}</li>)}
        </ul>
        <p className={s.node}>
          <b className={s.nodeName}>{DIAGRAM.clients}</b>
          <span className={s.nodeDetail}>{clients.join(", ")}</span>
        </p>
      </div>
    </figure>
  );
}

import Link from "next/link";
import type { Route } from "next";
import Logomark from "@/components/logomark";
import { HeaderAccountActions } from "@/components/site-nav/desktop-primary-nav";
import { primaryCallToAction } from "@/lib/commercial-state";
import { resolveEntries, resolveGroups, V34_MORE_GROUPS, V34_PRIMARY_NAV } from "@/lib/v34/nav";
import tokens from "../tokens.module.css";
import { current } from "./current";
import MobileDrawer from "./mobile-drawer";
import s from "./site-header.module.css";

/**
 * The sticky bar: brand, six primary items, Sign in and the filled start action ("Start free", or
 * "Request access" while the deployment refuses self-serve). Below 1001px they give way to the
 * drawer;
 * Home alone keeps a compact start action beside it. Held routes are filtered out of every list before they reach a client component.
 */
export default function SiteHeader({ currentPath = "", deep }: { currentPath?: string; deep?: boolean }) {
  const primary = resolveEntries(V34_PRIMARY_NAV);
  const groups = resolveGroups(V34_MORE_GROUPS);
  const start = primaryCallToAction();
  return (
    /* data-v34-header: the retained pages' stylesheets find their page root by the header it holds. */
    <header className={`${deep ? tokens.deep : tokens.paper} ${s.header}`} data-v34-header="">
      <div className={s.inner}>
        <Link href="/" className={s.brand} aria-label="TAVONEL home" prefetch={false}>
          <Logomark size={31} className={s.mark} />
          <span className={s.wordmark}>TAVONEL</span>
        </Link>
        <div className={s.center}>
          <nav aria-label="Primary">
            <ul className={s.list}>
              {primary.map((link) => (
                <li key={link.href}>
                  <Link className={s.link} href={link.href as Route} aria-current={current(link.href, currentPath)} prefetch={false}>
                    {link.label}
                  </Link>
                </li>
              ))}
            </ul>
          </nav>
        </div>
        <div className={s.actions}>
          <HeaderAccountActions
            start={start}
            labels={{ signIn: "Sign in", workspace: "Open workspace" }}
            className={s.cta}
            signInClassName={s.signIn}
          />
        </div>
        {currentPath === "/" ? (
          <div className={s.compact} data-header-compact="">
            <HeaderAccountActions
              start={start}
              labels={{ signIn: "Sign in", workspace: "Workspace" }}
              className={s.cta}
              signInClassName={s.compactSignIn}
            />
          </div>
        ) : null}
        <MobileDrawer primary={primary} groups={groups} start={start} />
      </div>
    </header>
  );
}

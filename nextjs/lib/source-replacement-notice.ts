import { checkConnectorSourceAccessForViewer } from "./connector-source-access";
import { collectionSourceGroups, memberSourcesRefusal, type ScopeViewer } from "./member-source-scope";
import { newerVersions, readSourceReplacements, supersessionOf, type SupersessionNotice, type WorldSources } from "./source-replacement";
import { ACTIVE_WORLD_PAGE_MAX, listFoundationActiveWorlds } from "./world-store";

type WorldRef = { collectionId: string; manifestDigest: string; documentIds?: readonly string[] };

/*
  The supersededBy / freshnessWarning fields of list_worlds and ask_world, by collection id.

  A workspace with no replacement rows pays one read and nothing else. With rows, the sources of
  the Worlds come from their stored packages.
  ponytail: successors are sought among the first 50 active Worlds and each package is re-read per
  request; store a per-World source set if that shows up in latency.

  A viewer learns of a newer version only if it is within their own scope, and is named a successor
  World only if they may read every source of it. Never throws: the fields are additive, and a
  failure here must not take a list or an answer down.
*/
export async function supersessionNotices(
  viewer: ScopeViewer, worlds: readonly WorldRef[], options: { nameSuccessor: boolean },
): Promise<Map<string, SupersessionNotice>> {
  const notices = new Map<string, SupersessionNotice>();
  try {
    const rows = await readSourceReplacements(viewer.workspaceKey);
    if (rows.length === 0) return notices;

    const cache = new Map<string, Promise<WorldSources | null>>();
    const sourcesOf = (world: WorldRef) => {
      let loaded = cache.get(world.collectionId);
      if (!loaded) {
        loaded = (async () => {
          if (world.documentIds) return { ...world, documentIds: world.documentIds };
          const groups = await collectionSourceGroups(viewer.workspaceKey, world.collectionId, world.manifestDigest);
          return Array.isArray(groups) ? { ...world, documentIds: groups.flat() } : null;
        })();
        cache.set(world.collectionId, loaded);
      }
      return loaded;
    };

    let active: Promise<WorldSources[]> | null = null;
    const activeWorlds = () => active ??= (async () => {
      const listed = await listFoundationActiveWorlds(viewer.workspaceKey, { limit: ACTIVE_WORLD_PAGE_MAX, cursor: null });
      const found: WorldSources[] = [];
      // One at a time: a package can be large, and this is not the path anyone is waiting on.
      for (const world of listed.ok ? listed.worlds : []) {
        const sources = await sourcesOf(world);
        if (sources) found.push(sources);
      }
      return found;
    })();

    const readable = async (world: WorldSources) =>
      !await memberSourcesRefusal(viewer, world.documentIds)
      && (await checkConnectorSourceAccessForViewer(viewer.workspaceKey, [...world.documentIds], viewer.userId)).ok;

    for (const ref of worlds) {
      const world = await sourcesOf(ref);
      if (!world) continue;
      const newer = newerVersions(rows, world.documentIds);
      if (newer.length === 0 || await memberSourcesRefusal(viewer, newer)) continue;
      const successors: WorldSources[] = [];
      if (options.nameSuccessor) {
        for (const other of await activeWorlds()) {
          if (other.documentIds.some((id) => newer.includes(id)) && await readable(other)) successors.push(other);
        }
      }
      notices.set(ref.collectionId, supersessionOf(rows, world, successors));
    }
  } catch { /* additive only */ }
  return notices;
}

/** The same two fields for a single World, to spread into a response body. Empty when it is current. */
export async function supersessionFields(
  viewer: ScopeViewer, world: WorldRef, options: { nameSuccessor: boolean },
): Promise<SupersessionNotice> {
  return (await supersessionNotices(viewer, [world], options)).get(world.collectionId) ?? {};
}

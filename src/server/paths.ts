// Pure helpers behind polyarchy-explain-access: path finding over a
// "parents" relation (member → the groups/roles it belongs to) and parsing of
// dynamic-group memberOf rules. No Graph calls here, so both are unit-tested
// directly (tests/paths.test.mjs).

export interface FindPathsOptions {
  /** Longest path, in hops, worth reporting (user → … → target). */
  maxDepth?: number;
  /** Stop once this many paths have been found. */
  maxPaths?: number;
  /** Hard cap on parentsOf() lookups, so a dense tenant can't run away. */
  maxLookups?: number;
}

/**
 * Every path from startId up to targetId, shortest first, following
 * parentsOf(id). Paths never revisit a node, so membership cycles are safe.
 * parentsOf is memoised: each id is looked up at most once.
 */
export async function findPaths(
  startId: string,
  targetId: string,
  parentsOf: (id: string) => Promise<string[]>,
  { maxDepth = 8, maxPaths = 10, maxLookups = 200 }: FindPathsOptions = {}
): Promise<string[][]> {
  if (startId === targetId) return [[startId]];
  const memo = new Map<string, Promise<string[]>>();
  let lookups = 0;
  const parents = (id: string) => {
    let p = memo.get(id);
    if (!p) {
      if (lookups >= maxLookups) return Promise.resolve([]);
      lookups++;
      p = parentsOf(id);
      memo.set(id, p);
    }
    return p;
  };

  const found: string[][] = [];
  let frontier: string[][] = [[startId]];
  for (let depth = 1; depth <= maxDepth && frontier.length && found.length < maxPaths; depth++) {
    const next: string[][] = [];
    for (const path of frontier) {
      const tail = path[path.length - 1];
      for (const parent of await parents(tail)) {
        if (path.includes(parent)) continue; // a cycle
        const extended = [...path, parent];
        if (parent === targetId) {
          found.push(extended);
          if (found.length >= maxPaths) return found;
        } else {
          next.push(extended);
        }
      }
    }
    frontier = next;
  }
  return found;
}

const GUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/**
 * Source group ids of a dynamic-group rule that uses the memberOf operator
 * ("MemberOf Next"): user.memberOf -any (group.objectId -in ['id1', 'id2']).
 * Members of those groups (direct members only, per the rule engine) are in
 * the dynamic group. Returns [] for rules without memberOf.
 */
export function memberOfRuleSources(rule: string | null | undefined): string[] {
  if (!rule) return [];
  const ids = new Set<string>();
  const clause = /memberof\s+-any\s*\(\s*group\.objectid\s+-in\s*\[([^\]]*)\]/gi;
  for (const m of rule.matchAll(clause)) {
    for (const id of m[1].match(GUID) ?? []) ids.add(id.toLowerCase());
  }
  return [...ids];
}

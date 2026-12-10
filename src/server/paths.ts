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
  /** Most partial paths held for the next level, so shared ancestors can't explode memory. */
  maxQueued?: number;
  /** parentsOf() calls in flight at once. */
  concurrency?: number;
}

export interface FindPathsResult {
  /** Paths as node ids, start first, target last; shortest first. */
  paths: string[][];
  /** True when a limit stopped the search, so there may be paths not shown. */
  truncated: boolean;
}

/**
 * Every path from startId up to targetId, shortest first, following
 * parentsOf(id). Paths never revisit a node, so membership cycles are safe.
 * Breadth first, one level at a time: a level's distinct nodes are looked up
 * together, a few at once, and each id is looked up at most once. Any limit
 * that cuts the search short sets truncated.
 */
export async function findPaths(
  startId: string,
  targetId: string,
  parentsOf: (id: string) => Promise<string[]>,
  { maxDepth = 8, maxPaths = 10, maxLookups = 200, maxQueued = 2000, concurrency = 6 }: FindPathsOptions = {}
): Promise<FindPathsResult> {
  if (startId === targetId) return { paths: [[startId]], truncated: false };
  const memo = new Map<string, string[]>();
  let lookups = 0;
  let truncated = false;

  /** Fill memo for ids not yet looked up, at most `concurrency` at a time. */
  const lookUp = async (ids: string[]) => {
    const todo = ids.filter((id) => !memo.has(id));
    if (todo.length > maxLookups - lookups) {
      truncated = true;
      for (const id of todo.splice(maxLookups - lookups)) memo.set(id, []); // over budget: treated as a dead end
    }
    lookups += todo.length;
    let i = 0;
    const worker = async () => {
      while (i < todo.length) {
        const id = todo[i++];
        memo.set(id, await parentsOf(id));
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, todo.length) }, worker));
  };

  const found: string[][] = [];
  let frontier: string[][] = [[startId]];
  for (let depth = 1; depth <= maxDepth && frontier.length; depth++) {
    await lookUp([...new Set(frontier.map((p) => p[p.length - 1]))]);
    const next: string[][] = [];
    for (const path of frontier) {
      for (const parent of memo.get(path[path.length - 1]) ?? []) {
        if (path.includes(parent)) continue; // a cycle
        if (parent === targetId) {
          found.push([...path, parent]);
          // one past the cap tells "exactly maxPaths" from "more than maxPaths"
          if (found.length > maxPaths) return { paths: found.slice(0, maxPaths), truncated: true };
        } else if (next.length < maxQueued) {
          next.push([...path, parent]);
        } else {
          truncated = true;
        }
      }
    }
    frontier = next;
    if (depth === maxDepth && frontier.length) truncated = true; // deeper chains not followed
  }
  return { paths: found, truncated };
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

# EntraPulse Polyarchy

**An interactive Microsoft Entra ID identity relationship visualization, served as an MCP App.**

[![npm](https://img.shields.io/npm/v/entrapulse-polyarchy)](https://www.npmjs.com/package/entrapulse-polyarchy)
[![npm downloads](https://img.shields.io/npm/dm/entrapulse-polyarchy)](https://www.npmjs.com/package/entrapulse-polyarchy)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

![EntraPulse Polyarchy — live identity relationship graph rendered inside an MCP client](https://raw.githubusercontent.com/darrenjrobinson/entrapulse-polyarchy/main/entrapulse-polyarchy-mcp.jpg)

In 2003 Microsoft demoed *PolyArchy Server* — a web visual over identity data showing
intersecting relationship hierarchies, where clicking a datapoint flipped the whole view
to that context. It never shipped. This is it, finally real: a live D3 force-graph over
your Entra ID tenant that renders **inside your MCP client** (Claude Desktop, VS Code
Copilot, M365 Copilot, ChatGPT, Cursor, Goose, Postman — anything that supports the
[MCP Apps](https://modelcontextprotocol.io/docs/extensions/apps) extension).

Ask your assistant *"show me the identity polyarchy around Rebecca"* and explore:

- **Org** — manager chains and direct reports
- **Groups** — memberships, and group fan-out to members
- **Attributes** — pivot hubs linking everyone who shares a value: pick from the
  common defaults (department, office, city…) or type ahead into the full Graph
  attribute catalog, including nested paths like
  `onPremisesExtensionAttributes/extensionAttribute9`
- **Access** — directory roles and app assignments. An app granted to a group is
  drawn person → group → app, so you can see which membership brought it

Ask **why** someone has something and the polyarchy answers: *"Why does Ada have
access to Payroll?"* finds every path from the person to the group, role or app,
through nested groups too, and lights those paths up on the canvas (see
[Explain access](#explain-access)).

Prefer data over pictures? `polyarchy-report` returns the same relationships as
structured JSON — manager chain, group memberships with type and assigned/dynamic,
roles, app assignments — for the assistant to reason over, no UI required.

## Exploring

- **Click** a node to open its profile panel (photo, attributes, manager chain link).
- **Double-click** any node — or use the panel's *Set as focus* button — to flip the
  whole context to it: hop distances re-anchor, the view glides to center, and its
  relationships load. The original PolyArchy interaction.
- **Reset** (toolbar) clears the canvas for a fresh lineage without losing anything:
  everything fetched this session stays cached, so re-exploring the same people,
  groups or cohorts rebuilds instantly with **zero extra Graph calls**. The status
  bar shows when a neighbourhood was served from cache.
- **Expand / Minimise** (toolbar) toggles the app between fullscreen and its inline
  card. The automatic fullscreen claim happens only when a polyarchy opens, so this
  is the way back to full canvas after minimising in the host. Hidden on hosts
  without fullscreen support.
- **Hover** a node to highlight its neighbourhood: its direct relationships stay lit
  and everything else fades back. Hover an edge (anywhere near it: the target is
  wider than the line, at any zoom) and a tooltip appears at once naming both ends
  and the relationship, such as *Ada · Member of (dynamic) · All Staff*, while the
  line itself brightens.
- **Fit** (toolbar button only, no shortcut) frames the whole graph. The canvas also
  refits by itself when an expansion leaves any node outside the window.
- **Redistribute** (toolbar, or **R** while the graph has focus) re-lays out a
  tangled graph as a radial tree around the focus, then frames the result. The focus
  stays put. Useful once several intersections are loaded and the forces alone keep
  the knots.
- **Keyboard:** Tab moves through the nodes. On a selected node, Enter or Space opens
  its profile and **F makes it the focus**, the keyboard equivalent of double-click
  (F is not Fit). **R** redistributes from anywhere on the graph, and **Esc** clears explained paths. Shortcuts only act
  while the graph has focus, never while you're typing or on the toolbar.
- **Why does ‹focus› have this?** (profile panel, on a group, role or app while a
  person is the focus) explains how they reach it: the paths light up and everything
  else fades. **Esc** (with the graph focused), a click on empty canvas, or Reset
  clears the paths.
- **Export** (toolbar) saves the whole graph, not just the visible part, as a PNG and
  as JSON (`polyarchy-<focus>-<date>`), ready for a ticket or an access review. Lit-up
  explain paths come out as shown, and the JSON carries them with their notes. Shown
  only on hosts that support file downloads.
- **Legend** checkboxes filter relationship kinds and object types in place.
- **Search** follows the view: on the Groups tab it searches groups (showing type and
  assigned/dynamic), everywhere else people. Picking a group makes it the focus and fans
  out its members — the starting point for large orgs.

The graph accumulates across dimensions: one intersecting polyarchy, not four separate
charts. Nodes sit on **rings by hop** around the focus, so the first ring is everything
one relationship away, the second two away, and so on; a big group fan-out widens its
ring rather than piling up. Newly loaded nodes grow out of the node you expanded and
fade in, and colours ease when the focus moves. **People** are shaded by degrees of
separation from the focus (blue ramp); **groups, roles, apps and attribute hubs** wear
the colour of the relationship that connects them — matching their edges — faded with
distance so the hop cue survives. Membership of a **dynamic group** is drawn dashed,
and a group's profile panel shows its kind (Microsoft 365, security, mail-enabled security or distribution list),
whether membership is assigned or dynamic, and the membership rule. Zoomed out, labels
give way to the shapes, except for the focus, the selected node and any explained path. Light and dark
theme follow your MCP client.

### Batched photos and logos

Every node image used to be its own tool call, one full round trip through your MCP
client per person, group or app, so expanding someone with hundreds of groups or
apps queued hundreds of calls and the canvas stalled while they drained. Images are
now **batched**: the app collects the photos and logos a fan-out needs and asks for
up to 100 in a single call, and the server fetches them in bulk:

- **People and Microsoft 365 group photos** go through Graph JSON batching, 20
  photos per Graph request with a few requests in flight, retrying only the
  throttled ones after Graph's `Retry-After`.
- **Application logos** (the app's own branding, else its gallery logo, inlined
  from Microsoft's CDN) are fetched a few at a time, each app once.

A 200-node expansion now needs about **2 image calls instead of 200**. The more
groups and apps an account has, the bigger the saving. Measured on a live tenant,
33 photos arrived in one call in about a second, where fetching just 12 one by one
took three. Images land in a few bursts, so the canvas redraws a few times instead
of hundreds. Anything without an image (security groups, roles, a failed fetch) still
falls back to initials or the type icon, and every image is remembered for the
session, so Reset and re-exploring cost nothing.

## Explain access

![Explain access: Ava Chen's path to Google Workspace lit up on the canvas, the explanation card on the left and the "Why does Ava Chen have this?" button in the app's profile panel](https://raw.githubusercontent.com/darrenjrobinson/entrapulse-polyarchy/main/entrapulse-polyarchy-mcp-explain-access.jpg)

`polyarchy-explain-access` takes a person and a target (a group, directory role or
app, by name or object id) and returns a verdict, every path from one to the other,
shortest first, and the notes an admin needs to act on it:

- **Groups:** every chain of nested memberships that leads to the group, not just
  the fact that the person is in it.
- **Roles:** a role held directly, or through a role-assignable group, with its scope
  when it's limited to an administrative unit. Only active assignments are shown;
  PIM-eligible ones aren't until they're activated.
- **Apps:** the assignment made to the person or to one of their groups, with the
  app role's name. Entra passes an app assignment on to a group's **direct members
  only**, so when the person reaches an assigned group only through nesting, the
  notes say so, the case behind many "but they're in the group!" tickets. An app
  that doesn't require assignment gets its own verdict: no assignment isn't the same
  as no access when anyone in the tenant can sign in.
- **Dynamic groups:** when a rule-based group on a path uses the `memberOf` operator,
  the notes name the source group the person currently matches it through, remind you
  that such rules update about twice a day (so the membership Entra holds may date from
  an earlier evaluation), and flag a rule that's been paused.
- **Limits:** the search follows up to 8 levels of nesting and reports up to 10
  paths. When it stops early, the notes say so, since every route grants access and
  all of them matter when removing it.

The assistant gets the paths as text (each step with its object id) and as
structured data. The app focuses on the person, lights up the paths and shows the
same explanation and notes in a card beside them (× or Esc clears it).
Everything runs within the scopes listed below: targets are looked up through the
group, directory role and service principal endpoints, and app assignments come from
the app's own assignment list (`Application.Read.All`). Ambiguous names
return the candidates instead of guessing, the same as `visualize-identity`.

## Install (Claude Desktop example)

```json
{
  "mcpServers": {
    "entrapulse-polyarchy": {
      "command": "npx",
      "args": ["-y", "entrapulse-polyarchy"]
    }
  }
}
```

That's it for most tenants — **no app registration needed**. Be aware of what that
means: with no configuration the server signs you in through **Microsoft's first-party
"Microsoft Graph Command Line Tools" public client**
(client ID `14d82eec-204b-4c2f-b7e8-296a70dab67e`) — the same well-known app the Graph
PowerShell/CLI tooling uses. It exists in every tenant and already has broad delegated
consent in many. Hardened environments commonly block or restrict this app (Conditional
Access, consent policies, or app management restrictions) — if that's your tenant, use
[your own app registration](#hardened-tenants-bring-your-own-app-registration) instead;
everything else works identically.

Sign-in happens on the first tool call — and then never again:

- Tokens persist in your **OS keychain** (DPAPI/Keychain/libsecret).
- The signed-in account is remembered in `~/.entrapulse-polyarchy/auth-record.json`,
  so **freshly spawned server processes sign in silently** — MCP clients respawn stdio
  servers freely, and none of those spawns re-prompt.
- Token acquisition is **single-flighted and cached in-process**: a focus flip fires a
  dozen-plus concurrent Graph calls (expansion + batched photos and logos), and they all share one token
  request instead of racing the MSAL cache.
- Every auth event is mirrored to `~/.entrapulse-polyarchy/auth.log` with timings
  (silent acquisitions are milliseconds; anything interactive is obvious) — the first
  place to look if you ever see a prompt you didn't expect.

## Auth modes

| Mode | Configure | Notes |
|---|---|---|
| **Interactive** (default) | nothing — or `TENANT_ID` + `CLIENT_ID` to use your own app | System browser sign-in (random loopback port — register `http://localhost` portless); delegated permissions; `/me` is the default focus |
| **Device code** | `USE_DEVICE_CODE=true` | Headless/SSH — code printed to the server log |
| **App-only** | `TENANT_ID` + `CLIENT_ID` + `CLIENT_SECRET` | Application permissions; no `/me`, so always pass a person to `visualize-identity` / `polyarchy-report` |
| **Client-provided token** | `USE_CLIENT_TOKEN=true` (+ optional `ACCESS_TOKEN`) | The MCP client supplies/refreshes a Graph bearer token via the `set-access-token` tool — seamless SSO for hosts like EntraPulse that already hold one |

Other env vars: `POLYARCHY_DISABLE_TOKEN_CACHE=true` disables OS-keychain token
persistence; `POLYARCHY_AUTH_RECORD=<path>` relocates the persisted sign-in record
(delete the file to force a fresh sign-in).

### Permissions (delegated)

| Scope | Used for |
|---|---|
| `User.Read.All` | org hierarchy, search, attribute pivots |
| `Group.Read.All` | group memberships and members |
| `RoleManagement.Read.Directory` | directory roles, and roles granted through groups (explain access) |
| `Application.Read.All` | app logos and app roles, finding apps by name, and who an app is assigned to (explain access) |
| `Directory.Read.All` | a person's own app assignments: the **Access** view and `polyarchy-report`'s apps |

A person's app assignments come from `/users/{id}/appRoleAssignments`, which Graph
gates behind `Directory.Read.All` or `AppRoleAssignment.ReadWrite.All`.
`Application.Read.All` isn't enough for it. Use `Directory.Read.All`: it's read-only,
while the other one can also change assignments. Without it, the Access view and the
report's apps return a 403 naming the scope, and everything else keeps working,
explain access included, which reads assignments from the app's side instead.

The default first-party client typically has broad delegated consent already. Missing
consent shows up as a clear 403 message naming the scope — ask your assistant to run
`get-auth-status` to see exactly which app registration, scopes and account your token
contains.

Scopes and directory roles are separate gates: the token must always carry the scopes
above (an admin role can't substitute for them), while on the user side plain member
default permissions cover everything this app reads — no admin role required. Only
tenants that restrict default user read access (or guest users) need a role that
includes directory read, for which **Directory Readers** is the least-privileged fit.

### Hardened tenants: bring your own app registration

If the Graph Command Line Tools app is blocked, unconsented, or you simply want an
app you control (own Conditional Access targeting, own consent trail), point the server
at your own registration — supported in both interactive and device-code modes:

1. **Entra admin center → App registrations → New registration** — single tenant is fine.
2. **Authentication → Add a platform → Mobile and desktop applications** — add redirect
   URI **`http://localhost`** (no port!), and enable **Allow public client flows** if you
   want device-code sign-in. The port matters: interactive sign-in listens on a **random
   loopback port** each time (e.g. `http://localhost:51106`), and Entra only ignores the
   port when the registered redirect is the portless `http://localhost`. Registering a
   fixed port like `:3000`, or reusing an app that only has web redirects (Graph
   Explorer, for instance), fails with a reply-URL mismatch.
3. **API permissions → Microsoft Graph → Delegated** — add the scopes from the
   table above (leave out `Directory.Read.All` if you don't need the Access view or
   the report's apps), then **Grant admin consent**.
4. Configure the server with your IDs:

```json
{
  "mcpServers": {
    "entrapulse-polyarchy": {
      "command": "npx",
      "args": ["-y", "entrapulse-polyarchy"],
      "env": {
        "TENANT_ID": "<your-tenant-guid>",
        "CLIENT_ID": "<your-app-registration-client-id>"
      }
    }
  }
}
```

Setting `TENANT_ID` alone (without `CLIENT_ID`) is also useful on its own: it pins
sign-in to your tenant instead of the `common` endpoint, which multi-tenant users and
guest accounts often want regardless of which client app is used.

## Attribute pivots

The Attributes view groups people around shared values. The toolbar picker offers the
everyday pivots (Department, Job title, Company, Office, City, State, Employee type),
plus **Other attributes…** which opens a type-ahead over the full Graph user-attribute
catalog — all fifteen `onPremisesExtensionAttributes`, `employeeOrgData/costCenter`,
`onPremisesSamAccountName`, `employeeId` and ~50 more. Matching is forgiving (`ext9`
finds `extensionAttribute9`), free text is accepted for anything uncatalogued, and
attributes you pick join the dropdown for the rest of the session. Nested paths are
resolved server-side: the needed property is `$select`ed on demand and cohort filters
use Graph advanced queries, with attribute paths validated before they reach an OData
filter.

## Tools

| Tool | Purpose |
|---|---|
| `visualize-identity` | Open the polyarchy focused on you, or `{search: "name"}` / `{userId}`. Ambiguous names don't guess: the tool returns the candidates (with object ids) so the assistant can ask which one you meant, then re-call with `userId`. A GUID passed as `search` is treated as an object id directly |
| `polyarchy-expand` | Relationships for one node as a nodes/edges delta (org/groups/access/attributes; group/role members; attribute cohorts — `attr` accepts nested paths). The full delta — every node with object id, and group type / assigned-vs-dynamic for groups — is returned to the caller; it does not redraw an already-open canvas (the UI fetches its own data on interaction) |
| `polyarchy-search` | Find people by name/UPN (default), or groups by name/mail with `scope: "groups"` — returns each match with its object id, plus UPN and title/department for people or group type and assigned/dynamic for groups |
| `polyarchy-report` | Structured JSON report of a user's relationships, no UI needed: full manager chain + direct reports, group memberships (with group type and assigned/dynamic), directory roles, app assignments, core attributes — pick `dimensions` or take `all` |
| `polyarchy-explain-access` | Why a person has access to a group, role or app: `{target}` by name or object id (`targetType` narrows the search), with the person from `search` / `userId`, or you. Returns the verdict, every path shortest first, and notes on nesting, rule-based groups and PIM; opens the canvas with the paths lit up |
| `set-access-token` / `get-auth-status` | Token passthrough + auth diagnostics |

(`get-photos`, `get-app-logos`, `get-photo`, `get-app-logo` and `get-manager` also exist but are visible only to the app UI, not the model. They give user and Microsoft 365 group nodes their photos and application nodes their logos. The app uses the batched `get-photos` / `get-app-logos`, up to 100 images per call; the single-image tools remain for compatibility.)

## Development

```bash
npm install
npm run build        # tsc (server → build/server) + vite single-file (UI → build/ui/mcp-app.html)
npm start            # run the server on stdio
```

Test interactively with the [MCPJam inspector](https://github.com/MCPJam/inspector) or any
MCP Apps-capable host pointed at `node build/server/index.js`. The UI is one
self-contained HTML file (D3 inlined) satisfying the MCP Apps default CSP — the iframe
makes zero network calls; all Graph traffic flows through the server via `tools/call`.

### Releasing

```bash
npm version patch    # bumps package.json + server.json (synced automatically) and tags
git push --follow-tags
```

The tag triggers `.github/workflows/release.yml`, which publishes to npm (Trusted
Publishing — OIDC, provenance attested, no tokens) and then to the MCP registry
(`mcp-publisher login github-oidc`). No secrets are stored in the repo or in Actions.

## Origin story

Microsoft demoed PolyArchy Server at TechEd 2003 and never shipped it. In 2017 Darren
approximated it with MIM + Power BI + Journey Chart
([blog post](https://blog.darrenjrobinson.com/graphically-visualizing-identity-hierarchy-and-relationships/)).
In 2026, MCP Apps made the real thing possible — an identity polyarchy living inside
whatever AI client you already use, part of the [EntraPulse](https://github.com/darrenjrobinson) family.

MIT licensed.

import { searchUsers, searchGroups } from '../bridge.js';

// The search scope follows the active view: the Groups tab searches groups,
// every other tab searches people. Picking a hit hands it to onPick(hit, scope).
const SCOPES = {
  users: { placeholder: 'Search people…', fetch: searchUsers, render: userRow },
  groups: { placeholder: 'Search groups…', fetch: searchGroups, render: groupRow }
};
let scope = 'users';
let inputEl = null;
let resultsEl = null;

let timer = null;
let generation = 0; // bumped on every input/pick — responses tied to older ones are stale

export function initSearch(onPick) {
  const input = document.getElementById('search-input');
  const results = document.getElementById('search-results');
  inputEl = input;
  resultsEl = results;

  input.disabled = false;

  input.addEventListener('input', () => {
    clearTimeout(timer);
    const gen = ++generation; // even the short-term early-return invalidates in-flight requests
    const term = input.value.trim();
    if (term.length < 2) {
      results.hidden = true;
      return;
    }
    timer = setTimeout(async () => {
      try {
        const hits = await SCOPES[scope].fetch(term);
        if (gen !== generation) return; // stale response
        renderResults(results, hits, (hit) => {
          generation++; // a pick invalidates anything still in flight
          results.hidden = true;
          input.value = '';
          onPick(hit, scope);
        });
      } catch {
        if (gen !== generation) return; // stale failure — newer input owns the box
        renderResults(results, [], () => {});
      }
    }, 300);
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('#search-box')) results.hidden = true;
  });
}

/** Switch between people and group search; drops any open results and in-flight replies. */
export function setSearchScope(next) {
  if (!SCOPES[next] || next === scope) return;
  scope = next;
  generation++;
  if (inputEl) {
    inputEl.placeholder = SCOPES[scope].placeholder;
    inputEl.value = '';
  }
  if (resultsEl) resultsEl.hidden = true;
}

function renderResults(el, hits, onPick) {
  el.innerHTML = '';
  if (!hits.length) {
    const li = document.createElement('li');
    li.className = 'r-empty';
    li.textContent = 'No matches';
    el.appendChild(li);
  }
  for (const hit of hits) {
    const li = document.createElement('li');
    SCOPES[scope].render(li, hit);
    li.addEventListener('click', () => onPick(hit));
    el.appendChild(li);
  }
  el.hidden = false;
}

function row(li, title, subtitle) {
  const name = document.createElement('div');
  name.className = 'r-name';
  name.textContent = title;
  const sub = document.createElement('div');
  sub.className = 'r-sub';
  sub.textContent = subtitle;
  li.append(name, sub);
}

function userRow(li, u) {
  row(li, u.displayName ?? u.userPrincipalName,
    [u.jobTitle, u.department].filter(Boolean).join(' · ') || u.userPrincipalName);
}

function groupRow(li, g) {
  const types = g.groupTypes ?? [];
  const kind = types.includes('Unified') ? 'Microsoft 365'
    : g.securityEnabled && g.mailEnabled ? 'Mail-enabled security'
    : g.securityEnabled ? 'Security'
    : g.mailEnabled ? 'Distribution list'
    : 'Group';
  const membership = types.includes('DynamicMembership') ? 'Dynamic' : 'Assigned';
  row(li, g.displayName ?? g.id, [kind, membership, g.description].filter(Boolean).join(' · '));
}

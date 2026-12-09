const DA_ADMIN = 'https://admin.da.live';
const HLX_ADMIN = 'https://admin.hlx.page';

// Best-effort identity of the signed-in user: token claims first, then the AEM profile API.
export async function getUser(token) {
  try {
    const claims = JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    const id = claims.email || claims.preferred_username || claims.name;
    if (id) return id;
  } catch { /* not a JWT */ }
  try {
    const resp = await fetch(`${HLX_ADMIN}/profile`, { headers: { Authorization: `Bearer ${token}` } });
    if (resp.ok) {
      const { profile } = await resp.json();
      return profile?.email || profile?.name || '';
    }
  } catch { /* offline or blocked */ }
  return '';
}

// Notifications live in one folder per recipient: /.da/workflows/notifications/<email>/<id>.json
const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const folder = ({ org, repo, site }, email) => `${org}/${repo || site}/.da/workflows/notifications/${slug(email)}`;

export function pageLink({ org, repo, site }, path) {
  return `https://da.live/canvas#/${org}/${repo || site}${(path || '').replace(/\.html$/, '')}`;
}

export async function sendNotification(context, actions, email, payload) {
  const id = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
  const body = new FormData();
  body.append('data', new Blob([JSON.stringify({ ...payload, id })], { type: 'application/json' }));
  const resp = await actions.daFetch(`${DA_ADMIN}/source/${folder(context, email)}/${id}.json`, { method: 'POST', body });
  if (!resp.ok) throw new Error(`Could not notify ${email} (${resp.status})`);
}

export async function listNotifications(context, actions, email) {
  if (!email) return [];
  const resp = await actions.daFetch(`${DA_ADMIN}/list/${folder(context, email)}`);
  if (!resp.ok) return [];
  const files = (await resp.json()).filter((i) => i.ext === 'json');
  const loaded = await Promise.all(files.map(async (f) => {
    const r = await actions.daFetch(`${DA_ADMIN}/source/${folder(context, email)}/${f.name.replace(/\.json$/, '')}.json`);
    return r.ok ? r.json() : null;
  }));
  return loaded.filter(Boolean).sort((a, b) => (b.at || '').localeCompare(a.at || ''));
}

export async function dismissNotification(context, actions, email, id) {
  const resp = await actions.daFetch(`${DA_ADMIN}/source/${folder(context, email)}/${id}.json`, { method: 'DELETE' });
  if (!resp.ok && resp.status !== 404) throw new Error(`Could not dismiss (${resp.status})`);
}

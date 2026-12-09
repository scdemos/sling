const DA_ADMIN = 'https://admin.da.live';
const FOLDER = '.da/workflows';
const STEPS = ['Approve', 'Preview', 'Publish', 'Notify', 'Coworker AI'];

const LABELS = {
  title: 'Workflow name',
  save: 'Save',
  back: '← Dashboard',
  dashboard: 'Workflows',
  create: 'Create new workflow',
  empty: 'No workflows yet. Create your first one.',
  untitled: 'Untitled workflow',
  stepCount: (n) => `${n} step${n === 1 ? '' : 's'}`,
  modified: 'Modified',
  palette: 'Steps',
  paletteHint: 'Drag a step into the workflow, or click to add it at the end.',
  dropHere: 'Drag steps here to build your workflow.',
  remove: 'Remove step',
  stepName: 'Step name',
  prompt: 'AI prompt',
  promptPlaceholder: 'e.g. Review this page for tone and broken links, then summarize the issues.',
  saved: 'Saved',
  saving: 'Saving…',
  standalone: 'Open from Experience Workspace to save and load workflows.',
  recipients: (n) => (n ? `${n} recipient${n === 1 ? '' : 's'}` : 'No recipients yet'),
  approverCount: (n) => (n ? `${n} approver${n === 1 ? '' : 's'}` : 'No approvers yet'),
  promptSet: 'Prompt added',
  noPrompt: 'No prompt yet',
  nameRequired: 'Enter a workflow name first.',
  message: 'Notification message',
  messagePlaceholder: 'e.g. Please review the Japanese translation before publishing.',
  emails: 'Email addresses to notify',
  approvers: 'Email addresses of people who can approve',
  emailsPlaceholder: 'name@example.com, other@example.com',
  emailsHint: 'Press Enter to add each address.',
  invalidEmail: (e) => `Invalid email address: ${e}`,
};

const slugify = (s) => s.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  Object.entries(props).forEach(([k, v]) => {
    if (k === 'class') node.className = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2).toLowerCase(), v);
    else if (v !== undefined && v !== false) node.setAttribute(k, v === true ? '' : v);
  });
  node.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return node;
}

// DA_SDK only resolves when embedded in Experience Workspace; keep the page usable in a tab.
async function getSdk() {
  const timeout = new Promise((resolve) => { setTimeout(() => resolve(null), 3000); });
  try {
    const { default: sdk } = await import('https://da.live/nx/utils/sdk.js');
    return await Promise.race([sdk, timeout]);
  } catch {
    return null;
  }
}

function createStore(sdk) {
  const { org, repo, site } = sdk.context;
  const base = `${DA_ADMIN}/source/${org}/${repo || site}/${FOLDER}`;
  const list = `${DA_ADMIN}/list/${org}/${repo || site}/${FOLDER}`;
  return {
    async list() {
      const resp = await sdk.actions.daFetch(list);
      if (!resp.ok) return [];
      const items = await resp.json();
      return items.filter((i) => i.ext === 'json');
    },
    async load(name) {
      const resp = await sdk.actions.daFetch(`${base}/${name}.json`);
      if (!resp.ok) throw new Error(`Load failed (${resp.status})`);
      return resp.json();
    },
    async save(name, data) {
      const body = new FormData();
      body.append('data', new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
      const resp = await sdk.actions.daFetch(`${base}/${name}.json`, { method: 'POST', body });
      if (!resp.ok) {
        const detail = resp.headers.get('x-error') || '';
        throw new Error(`Save failed (${resp.status}) ${detail}`.trim());
      }
    },
  };
}

// Workflows are stored as a chain of nodes and edges, which the side panel reads.
function toSteps({ nodes = [], edges = [] } = {}) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const seen = new Set();
  const out = [];
  const visit = (id) => {
    if (seen.has(id) || !byId.has(id)) return;
    seen.add(id);
    out.push(byId.get(id));
    edges.filter((e) => e.source === id).forEach((e) => visit(e.target));
  };
  nodes.filter((n) => !edges.some((e) => e.target === n.id)).forEach((n) => visit(n.id));
  nodes.forEach((n) => visit(n.id));
  return out.map((n) => ({
    id: n.id,
    step: n.data?.step || n.data?.label,
    label: n.data?.label || '',
    prompt: n.data?.prompt || '',
    message: n.data?.message || '',
    emails: [...(n.data?.emails || [])],
    approvers: [...(n.data?.approvers || [])],
  }));
}

function fromSteps(steps) {
  const nodes = steps.map((s, i) => ({
    id: s.id,
    data: {
      label: s.label,
      step: s.step,
      ...(s.prompt?.trim() ? { prompt: s.prompt } : {}),
      ...(s.message?.trim() ? { message: s.message.trim() } : {}),
      ...(s.emails?.length ? { emails: s.emails } : {}),
      ...(s.approvers?.length ? { approvers: s.approvers } : {}),
    },
    position: { x: 0, y: i * 100 },
  }));
  const edges = steps.slice(1).map((s, i) => ({
    id: `e-${steps[i].id}-${s.id}`, source: steps[i].id, target: s.id,
  }));
  return { nodes, edges };
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const isNotify = (s) => s.step === 'Notify';
const isApprove = (s) => s.step === 'Approve';
const isCoworker = (s) => s.step?.startsWith('Coworker');
const newStep = (step) => ({
  id: `${step.toLowerCase().replace(/\W+/g, '-')}-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
  step,
  label: step,
  prompt: '',
  message: '',
  emails: [],
  approvers: [],
  open: true,
});

// Chip input: Enter, comma or leaving the field adds an address; × or Backspace removes it.
function emailField(s, key, label) {
  const id = `${key}-${s.id}`;
  const chips = el('span', { class: 'wf-chips' });
  const error = el('p', { class: 'wf-hint error', role: 'alert' });
  const input = el('input', { id, type: 'email', placeholder: LABELS.emailsPlaceholder });

  const render = () => chips.replaceChildren(...s[key].map((email) => el(
    'span',
    { class: 'wf-chip' },
    email,
    el('button', {
      type: 'button',
      class: 'wf-chip-x',
      'aria-label': `Remove ${email}`,
      onClick: () => {
        s[key] = s[key].filter((x) => x !== email);
        render();
      },
    }, '×'),
  )));

  const commit = () => {
    const value = input.value.trim().replace(/[,;]$/, '');
    if (!value) return;
    if (!EMAIL.test(value)) {
      error.textContent = LABELS.invalidEmail(value);
      return;
    }
    error.textContent = '';
    if (!s[key].includes(value)) s[key].push(value);
    input.value = '';
    render();
  };

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ',') {
      e.preventDefault();
      commit();
    } else if (e.key === 'Backspace' && !input.value && s[key].length) {
      s[key].pop();
      render();
    }
  });
  input.addEventListener('blur', commit);

  render();
  return el(
    'div',
    { class: 'wf-step-fields' },
    el('label', { for: id }, label),
    input,
    el('p', { class: 'wf-hint' }, LABELS.emailsHint),
    error,
    chips,
  );
}

function showEditor(root, store, initial, onBack) {
  const state = {
    name: initial?.data.name || initial?.slug || '',
    steps: toSteps(initial?.data),
  };
  let dragIndex = null;
  let dragStep = null;

  const status = el('span', { class: 'wf-status', role: 'status' }, store ? '' : LABELS.standalone);
  if (!store) status.classList.add('error');
  const setStatus = (text, error = false) => {
    status.textContent = text;
    status.classList.toggle('error', error);
  };

  const list = el('ol', { class: 'wf-steps', 'aria-label': 'Workflow steps' });

  const dropIndex = (clientY) => {
    const items = [...list.querySelectorAll(':scope > li')];
    const idx = items.findIndex((li) => {
      const r = li.getBoundingClientRect();
      return clientY < r.top + r.height / 2;
    });
    return idx === -1 ? items.length : idx;
  };

  const clearIndicators = () => {
    list.classList.remove('drop-end');
    list.querySelectorAll('.drop-before').forEach((n) => n.classList.remove('drop-before'));
  };

  function renderList() {
    list.replaceChildren();
    if (!state.steps.length) list.append(el('li', { class: 'wf-empty' }, LABELS.dropHere));
    state.steps.forEach((s, i) => {
      const fields = [];
      if (isCoworker(s)) {
        fields.push(el(
          'div',
          { class: 'wf-step-fields' },
          el('label', { for: `name-${s.id}` }, LABELS.stepName),
          el('input', {
            id: `name-${s.id}`,
            value: s.label,
            onInput: (e) => { s.label = e.target.value; },
          }),
        ), el(
          'div',
          { class: 'wf-step-fields' },
          el('label', { for: `prompt-${s.id}` }, LABELS.prompt),
          el('textarea', {
            id: `prompt-${s.id}`,
            rows: '5',
            placeholder: LABELS.promptPlaceholder,
            onInput: (e) => { s.prompt = e.target.value; },
          }, s.prompt),
        ));
      }
      if (isNotify(s)) {
        fields.push(el(
          'div',
          { class: 'wf-step-fields' },
          el('label', { for: `message-${s.id}` }, LABELS.message),
          el('textarea', {
            id: `message-${s.id}`,
            rows: '3',
            placeholder: LABELS.messagePlaceholder,
            onInput: (e) => { s.message = e.target.value; },
          }, s.message),
        ), emailField(s, 'emails', LABELS.emails));
      }
      if (isApprove(s)) fields.push(emailField(s, 'approvers', LABELS.approvers));

      let summary = '';
      if (isNotify(s)) summary = LABELS.recipients(s.emails.length);
      if (isApprove(s)) summary = LABELS.approverCount(s.approvers.length);
      if (isCoworker(s)) summary = s.prompt?.trim() ? LABELS.promptSet : LABELS.noPrompt;

      const titleChildren = [
        el('span', { class: 'wf-step-title' }, s.step),
        !s.open && summary && el('span', { class: 'wf-step-summary' }, summary),
      ];
      const head = fields.length
        ? el('button', {
          type: 'button',
          class: 'wf-step-toggle',
          'aria-expanded': String(!!s.open),
          onClick: () => {
            s.open = !s.open;
            renderList();
          },
        }, ...titleChildren, el('span', { class: 'wf-chevron', 'aria-hidden': 'true' }))
        : el('span', { class: 'wf-step-toggle static' }, ...titleChildren);

      const children = [el(
        'div',
        { class: 'wf-step-row' },
        el('span', { class: 'wf-num' }, String(i + 1)),
        head,
        el('button', {
          type: 'button',
          class: 'wf-remove',
          'aria-label': `${LABELS.remove}: ${s.step}`,
          onClick: () => {
            state.steps.splice(i, 1);
            renderList();
          },
        }, '×'),
      )];
      if (fields.length && s.open) children.push(el('div', { class: 'wf-step-body' }, ...fields));
      list.append(el('li', {
        class: 'wf-step',
        draggable: 'true',
        onDragstart: (e) => {
          dragIndex = i;
          dragStep = null;
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', s.step);
        },
        onDragend: () => { dragIndex = null; clearIndicators(); },
      }, ...children));
    });
  }

  list.addEventListener('dragover', (e) => {
    if (dragIndex === null && !dragStep) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = dragStep ? 'copy' : 'move';
    clearIndicators();
    const idx = dropIndex(e.clientY);
    const items = list.querySelectorAll(':scope > li.wf-step');
    if (idx < items.length) items[idx].classList.add('drop-before');
    else list.classList.add('drop-end');
  });
  list.addEventListener('dragleave', (e) => {
    if (!list.contains(e.relatedTarget)) clearIndicators();
  });
  list.addEventListener('drop', (e) => {
    e.preventDefault();
    let idx = dropIndex(e.clientY);
    clearIndicators();
    if (dragStep) {
      state.steps.splice(idx, 0, newStep(dragStep));
    } else if (dragIndex !== null) {
      const [moved] = state.steps.splice(dragIndex, 1);
      if (dragIndex < idx) idx -= 1;
      state.steps.splice(idx, 0, moved);
    }
    dragIndex = null;
    dragStep = null;
    renderList();
  });

  const palette = el(
    'aside',
    { class: 'wf-palette', 'aria-label': LABELS.palette },
    el('h2', {}, LABELS.palette),
    el('p', { class: 'wf-hint' }, LABELS.paletteHint),
    ...STEPS.map((step) => el('button', {
      type: 'button',
      class: 'wf-palette-item',
      draggable: 'true',
      onDragstart: (e) => {
        dragStep = step;
        dragIndex = null;
        e.dataTransfer.effectAllowed = 'copy';
        e.dataTransfer.setData('text/plain', step);
      },
      onDragend: () => { dragStep = null; clearIndicators(); },
      onClick: () => {
        state.steps.push(newStep(step));
        renderList();
      },
    }, step)),
  );

  const nameInput = el('input', {
    'aria-label': LABELS.title,
    placeholder: LABELS.title,
    value: state.name,
    onInput: (e) => { state.name = e.target.value; },
  });

  const saveBtn = el('button', {
    type: 'button',
    disabled: !store,
    onClick: async () => {
      const slug = slugify(state.name);
      if (!slug) {
        setStatus(LABELS.nameRequired, true);
        return;
      }
      setStatus(LABELS.saving);
      try {
        await store.save(slug, { name: state.name, ...fromSteps(state.steps) });
        setStatus(LABELS.saved);
      } catch (e) {
        setStatus(e.message, true);
      }
    },
  }, LABELS.save);

  renderList();
  root.replaceChildren(el(
    'div',
    { class: 'wf-app' },
    el(
      'header',
      { class: 'wf-toolbar' },
      el('button', { type: 'button', class: 'secondary', onClick: onBack }, LABELS.back),
      nameInput,
      saveBtn,
      status,
    ),
    el('div', { class: 'wf-main' }, palette, el('div', { class: 'wf-canvas' }, list)),
  ));
}

async function showDashboard(root, store) {
  const cards = el('ul', { class: 'wf-cards' });
  const note = el('p', { class: 'wf-status', role: 'status' }, store ? '' : LABELS.standalone);
  if (!store) note.classList.add('error');

  const open = (initial) => showEditor(root, store, initial, () => showDashboard(root, store));

  root.replaceChildren(el(
    'div',
    { class: 'wf-dashboard' },
    el(
      'header',
      { class: 'wf-dash-header' },
      el('h1', {}, LABELS.dashboard),
      el('button', { type: 'button', class: 'wf-primary', onClick: () => open(null) }, LABELS.create),
    ),
    note,
    cards,
  ));

  if (!store) return;
  try {
    const files = await store.list();
    const items = await Promise.all(files.map(async (f) => {
      const slug = f.name.replace(/\.json$/, '');
      try {
        return { slug, data: await store.load(slug), modified: f.lastModified };
      } catch {
        return { slug, data: { name: slug, nodes: [], edges: [] }, modified: f.lastModified };
      }
    }));
    if (!items.length) note.textContent = LABELS.empty;
    cards.replaceChildren(...items.map((item) => el('li', {}, el(
      'button',
      { type: 'button', class: 'wf-card', onClick: () => open(item) },
      el('h2', {}, item.data.name || item.slug || LABELS.untitled),
      el('p', {}, LABELS.stepCount((item.data.nodes || []).length)),
      item.modified && el('p', { class: 'wf-meta' }, `${LABELS.modified} ${new Date(item.modified).toLocaleDateString()}`),
    ))));
  } catch (e) {
    note.textContent = e.message;
    note.classList.add('error');
  }
}

(async function init() {
  const sdk = await getSdk();
  await showDashboard(document.getElementById('root'), sdk ? createStore(sdk) : null);
}());

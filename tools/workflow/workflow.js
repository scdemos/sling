import {
  getUser, pageLink, sendNotification, listNotifications, dismissNotification,
} from './shared.js';

const ADMIN = 'https://admin.hlx.page';

// DA_SDK only resolves when embedded by Experience Workspace; time out so the page stays testable in a tab.
async function getSdk() {
  const timeout = new Promise((resolve) => { setTimeout(() => resolve(null), 3000); });
  try {
    const { default: sdk } = await import('https://da.live/nx/utils/sdk.js');
    return await Promise.race([sdk, timeout]);
  } catch {
    return null;
  }
}

const DA_ADMIN = 'https://admin.da.live';

async function listWorkflows({ org, repo, site }, actions) {
  const resp = await actions.daFetch(`${DA_ADMIN}/list/${org}/${repo || site}/.da/workflows`);
  if (!resp.ok) return [];
  const items = await resp.json();
  return items.filter((i) => i.ext === 'json').map((i) => i.name.replace(/\.json$/, ''));
}

async function loadWorkflow({ org, repo, site }, actions, slug) {
  const resp = await actions.daFetch(`${DA_ADMIN}/source/${org}/${repo || site}/.da/workflows/${slug}.json`);
  if (!resp.ok) throw new Error(`Workflow request failed (${resp.status})`);
  return resp.json();
}

// Calls the AEM admin API ('preview' → aem.page, 'live' → aem.live) for the current page.
async function publishTo(env, { org, repo, site, path }, token) {
  const clean = (path || '').replace(/\.html$/, '').replace(/^\//, '');
  const resp = await fetch(`${ADMIN}/${env}/${org}/${repo || site}/main/${clean}`, {
    method: 'POST',
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!resp.ok) throw new Error(`${env === 'live' ? 'Publish' : 'Preview'} failed (${resp.status})`);
}

// One run record per page; its existence means the page is in a workflow.
function runUrl({ org, repo, site, path }) {
  const slug = (path || '').replace(/\.html$/, '').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase() || 'index';
  return `${DA_ADMIN}/source/${org}/${repo || site}/.da/workflows/runs/${slug}.json`;
}

async function getRun(context, actions) {
  const resp = await actions.daFetch(runUrl(context));
  return resp.ok ? resp.json() : null;
}

async function saveRun(context, actions, run) {
  const body = new FormData();
  body.append('data', new Blob([JSON.stringify(run)], { type: 'application/json' }));
  const resp = await actions.daFetch(runUrl(context), { method: 'POST', body });
  if (!resp.ok) throw new Error(`Could not start workflow (${resp.status})`);
}

async function deleteRun(context, actions) {
  const resp = await actions.daFetch(runUrl(context), { method: 'DELETE' });
  if (!resp.ok && resp.status !== 404) throw new Error(`Could not stop workflow (${resp.status})`);
}

// Order steps by following edges from the start; unconnected steps follow in canvas order.
function orderedSteps({ nodes = [], edges = [] }) {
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
  return out;
}

const stepLabels = (wf) => orderedSteps(wf).map((n) => n.data?.label || n.id);

// Notification message, keyed by step index.
const stepMessages = (wf) => Object.fromEntries(
  orderedSteps(wf).map((n, i) => [i, n.data?.message]).filter(([, m]) => m),
);

// Email addresses to notify, keyed by step index.
const stepEmails = (wf) => Object.fromEntries(
  orderedSteps(wf).map((n, i) => [i, n.data?.emails]).filter(([, e]) => e?.length),
);

// People allowed to approve, keyed by step index.
const stepApprovers = (wf) => Object.fromEntries(
  orderedSteps(wf).map((n, i) => [i, n.data?.approvers]).filter(([, a]) => a?.length),
);

// Steps that carry an AI prompt, keyed by step index.
const stepPrompts = (wf) => Object.fromEntries(
  orderedSteps(wf).map((n, i) => [i, n.data?.prompt?.trim()]).filter(([, p]) => p),
);

const timeAgo = (iso) => {
  const mins = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (Number.isNaN(mins)) return '';
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  if (mins < 1440) return `${Math.floor(mins / 60)}h ago`;
  return `${Math.floor(mins / 1440)}d ago`;
};

const make = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
};

function renderInbox(items, onDismiss) {
  const list = document.getElementById('inbox-list');
  const count = document.getElementById('inbox-count');
  count.hidden = !items.length;
  count.textContent = String(items.length);
  document.getElementById('inbox-empty').hidden = !!items.length;
  list.replaceChildren(...items.map((n) => {
    const card = make('li', 'inbox-item');

    const dismiss = make('button', 'dismiss', '×');
    dismiss.type = 'button';
    dismiss.setAttribute('aria-label', `Dismiss notification for ${n.page}`);
    dismiss.addEventListener('click', () => onDismiss(n));

    const top = make('div', 'inbox-top');
    top.append(make('span', 'inbox-time', n.at ? `${timeAgo(n.at)} · ${new Date(n.at).toLocaleString()}` : ''), dismiss);

    const open = make('a', 'open-link', `Open ${n.page || 'page'}`);
    open.href = n.link;
    open.target = '_blank';
    open.rel = 'noopener';

    const body = make('div', 'inbox-body');
    body.append(top);
    if (n.message) body.append(make('p', 'inbox-message', n.message));
    body.append(open);

    card.append(body);
    return card;
  }));
}

function setupTabs() {
  const tabs = [...document.querySelectorAll('.tab')];
  const selectTab = (selected) => tabs.forEach((tab) => {
    const on = tab === selected;
    tab.setAttribute('aria-selected', String(on));
    tab.tabIndex = on ? 0 : -1;
    document.getElementById(tab.getAttribute('aria-controls')).hidden = !on;
  });
  tabs.forEach((tab, i) => {
    tab.addEventListener('click', () => selectTab(tab));
    tab.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
      const next = tabs[(i + (e.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length];
      selectTab(next);
      next.focus();
    });
  });
}

(async function init() {
  setupTabs();
  const statusEl = document.getElementById('status');
  const startBtn = document.getElementById('start');
  const stopBtn = document.getElementById('stop');
  const startForm = document.getElementById('start-form');
  const activeEl = document.getElementById('active');
  const activeInfo = document.getElementById('active-info');
  const msg = document.getElementById('msg');

  const sdk = await getSdk();
  if (!sdk) {
    statusEl.textContent = 'Open this plugin from Experience Workspace to see page details.';
    statusEl.classList.add('error');
    startBtn.disabled = true;
    return;
  }

  const { context, token, actions } = sdk;

  // Workflow notifications addressed to the signed-in user.
  const me = await getUser(token);
  const refreshInbox = async () => {
    try {
      renderInbox(await listNotifications(context, actions, me), async (n) => {
        await dismissNotification(context, actions, me, n.id);
        refreshInbox();
      });
    } catch { /* keep the previous list */ }
  };
  refreshInbox();
  setInterval(() => { if (!document.hidden) refreshInbox(); }, 30000);

  const manage = document.getElementById('manage');
  const ref = context.ref && context.ref !== 'main' ? `?ref=${context.ref}` : '';
  manage.href = `https://da.live/app/${context.org}/${context.repo || context.site}/tools/workflow/admin${ref}`;
  manage.hidden = false;

  const picker = document.getElementById('workflow');
  const startFields = document.getElementById('start-fields');
  const previewEl = document.getElementById('preview-steps');
  picker.addEventListener('change', async () => {
    startFields.hidden = !picker.value;
    previewEl.hidden = true;
    if (!picker.value) return;
    const slug = picker.value;
    try {
      const steps = stepLabels(await loadWorkflow(context, actions, slug));
      if (picker.value !== slug) return;
      previewEl.replaceChildren(...steps.map((label) => {
        const li = document.createElement('li');
        li.textContent = label;
        return li;
      }));
      previewEl.hidden = !steps.length;
    } catch (e) {
      msg.textContent = e.message;
    }
  });
  try {
    (await listWorkflows(context, actions)).forEach((slug) => {
      picker.append(new Option(slug, slug));
    });
    picker.disabled = false;
  } catch {
    msg.textContent = 'Could not load workflows.';
  }

  const nextBtn = document.getElementById('next');
  const stepsEl = document.getElementById('active-steps');
  const rejectBtn = document.getElementById('reject');
  const approvalNote = document.getElementById('approval-note');
  const rejectForm = document.getElementById('reject-form');
  const actionsEl = document.getElementById('actions');
  const setRejecting = (on) => {
    rejectForm.hidden = !on;
    actionsEl.hidden = on;
  };
  const rejectTo = document.getElementById('reject-to');
  const rejectComment = document.getElementById('reject-comment');
  let currentRun = null;
  let waiting = false;
  let canWatchChat = false;

  const stepDetails = (run, i) => {
    const fmt = (t) => (t ? new Date(t).toLocaleString() : '');
    const times = run.times?.[i] || {};
    const rows = [
      ['Started', fmt(times.started || (i === 0 ? run.startedAt : ''))],
      ['Completed', fmt(times.completed)],
      ['Message', run.messages?.[i] || ''],
      ['Notify', (run.emails?.[i] || []).join(', ')],
      ['Approvers', (run.approvers?.[i] || []).join(', ')],
    ].filter(([, v]) => v);
    const dl = document.createElement('dl');
    dl.append(...rows.flatMap(([k, v]) => {
      const dt = document.createElement('dt');
      dt.textContent = k;
      const dd = document.createElement('dd');
      dd.textContent = v;
      return [dt, dd];
    }));
    const rejections = (run.rejections || []).filter((r) => r.to === i).map((r) => {
      const box = document.createElement('div');
      box.className = 'rejection';
      const head = document.createElement('div');
      head.textContent = `Rejected from ${run.steps[r.from]} ${fmt(r.at)}${r.by ? ` by ${r.by}` : ''}`;
      box.append(head);
      if (r.comment) {
        const comment = document.createElement('p');
        comment.textContent = r.comment;
        box.append(comment);
      }
      return box;
    });
    const host = { Preview: ['aem.page', 'Open preview'], Publish: ['aem.live', 'Open live page'] }[run.steps[i]];
    if (host) {
      const { org, repo, site } = context;
      const path = (run.page || '').replace(/\.html$/, '').replace(/\/index$/, '/');
      const link = document.createElement('a');
      link.href = `https://main--${repo || site}--${org}.${host[0]}${path.startsWith('/') ? path : `/${path}`}`;
      link.target = '_blank';
      link.rel = 'noopener';
      link.textContent = host[1];
      const wrap = document.createElement('div');
      wrap.append(dl, ...rejections, link);
      wrap.className = 'step-link';
      return wrap;
    }
    if (!rejections.length) return dl;
    const wrap = document.createElement('div');
    wrap.append(dl, ...rejections);
    return wrap;
  };

  const showRun = (run) => {
    currentRun = run;
    const active = !!run;
    activeEl.hidden = !active;
    startForm.hidden = active;
    if (!active) return;
    const steps = run.steps || [];
    const current = run.current || 0;
    const title = document.createElement('strong');
    title.textContent = run.workflow || 'Untitled';
    const lines = [
      run.startedBy && `Started by ${run.startedBy}`,
      run.startedAt && new Date(run.startedAt).toLocaleString(),
    ].filter(Boolean).map((text) => {
      const small = document.createElement('small');
      small.textContent = text;
      return small;
    });
    activeInfo.replaceChildren(title, ...lines);
    const done = Math.min(current, steps.length);
    const bar = document.getElementById('progress-bar');
    bar.style.width = `${steps.length ? (done / steps.length) * 100 : 0}%`;
    bar.parentElement.setAttribute('aria-valuemax', String(steps.length));
    bar.parentElement.setAttribute('aria-valuenow', String(done));
    document.getElementById('progress-text').textContent = `${done} of ${steps.length} steps complete`;
    stepsEl.replaceChildren(...steps.map((label, i) => {
      const item = document.createElement('details');
      item.name = 'workflow-step';
      item.open = i === current;
      if (i < current) item.classList.add('done');
      if (i === current) item.classList.add('current');
      const summary = document.createElement('summary');
      summary.textContent = `${i + 1}. ${label}`;
      if (i === current) summary.setAttribute('aria-current', 'step');
      item.append(summary, stepDetails(run, i));
      return item;
    }));
    // Set after attaching so the exclusive-name accordion keeps the current step open.
    const currentEl = stepsEl.querySelector('details.current');
    if (currentEl) currentEl.open = true;
    nextBtn.hidden = current >= steps.length;
    const approvers = run.approvers?.[current] || [];
    const allowed = !approvers.length || approvers.some((a) => a.toLowerCase() === me.toLowerCase());
    nextBtn.disabled = waiting || !allowed;
    rejectBtn.disabled = !allowed;
    approvalNote.hidden = allowed;
    approvalNote.textContent = allowed ? '' : `Waiting for approval from: ${approvers.join(', ')}`;
    rejectBtn.hidden = current < 1;
    if (current < 1) setRejecting(false);
  };

  // Entering a Preview, Publish or Notify step runs it automatically.
  const STEP_ACTIONS = {
    Preview: {
      autoComplete: true,
      working: 'Previewing page…',
      done: 'Page previewed.',
      execute: () => publishTo('preview', context, token),
    },
    Publish: {
      autoComplete: true,
      working: 'Publishing page…',
      done: 'Page published.',
      execute: () => publishTo('live', context, token),
    },
    Notify: {
      autoComplete: true,
      working: 'Notifying…',
      done: 'Notifications sent.',
      execute: async (run, index) => {
        const from = await getUser(token);
        await Promise.all((run.emails?.[index] || []).map((email) => sendNotification(
          context,
          actions,
          email,
          {
            workflow: run.workflow,
            step: run.steps[index],
            message: run.messages?.[index] || '',
            page: run.page,
            link: pageLink(context, run.page),
            from,
            at: new Date().toISOString(),
          },
        )));
      },
    },
  };

  const moveNext = (run) => {
    const index = run.current || 0;
    const now = new Date().toISOString();
    const times = { ...run.times, [index]: { ...run.times?.[index], completed: now } };
    if (index + 1 < run.steps.length) times[index + 1] = { started: now };
    return { ...run, current: index + 1, times };
  };

  // Each automatic step runs once per workflow run; progress is stored in run.executed.
  // Steps flagged autoComplete move on to the next step as soon as they succeed.
  const runStepAction = async (run) => {
    const index = run.current || 0;
    const action = STEP_ACTIONS[run.steps?.[index]];
    if (!action || run.executed?.includes(index)) return;
    msg.textContent = action.working;
    try {
      await action.execute(run, index);
      let updated = { ...run, executed: [...(run.executed || []), index] };
      const advance = !!action.autoComplete;
      if (advance) updated = moveNext(updated);
      await saveRun(context, actions, updated);
      showRun(updated);
      msg.textContent = action.done;
      if (advance) await runStepAction(updated);
    } catch (e) {
      msg.textContent = e.message;
    }
  };

  rejectBtn.addEventListener('click', () => {
    rejectTo.replaceChildren(...currentRun.steps
      .map((label, i) => new Option(`${i + 1}. ${label}`, String(i)))
      .slice(0, currentRun.current || 0));
    rejectTo.value = String(rejectTo.options.length - 1);
    rejectComment.value = '';
    setRejecting(true);
    rejectComment.focus();
  });

  document.getElementById('reject-cancel').addEventListener('click', () => setRejecting(false));

  // Reject: send the workflow back to an earlier step and record why.
  rejectForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const from = Math.min(currentRun.current || 0, currentRun.steps.length - 1);
      const to = Number(rejectTo.value);
      const now = new Date().toISOString();
      const times = {};
      Object.entries(currentRun.times || {}).forEach(([k, v]) => { if (Number(k) < to) times[k] = v; });
      times[to] = { ...currentRun.times?.[to], started: now, completed: undefined };
      const run = {
        ...currentRun,
        current: to,
        awaiting: undefined,
        executed: (currentRun.executed || []).filter((i) => i < to),
        times,
        rejections: [
          ...(currentRun.rejections || []),
          {
            from, to, comment: rejectComment.value.trim(), by: await getUser(token), at: now,
          },
        ],
      };
      waiting = false;
      await saveRun(context, actions, run);
      setRejecting(false);
      showRun(run);
      msg.textContent = `Rejected back to ${run.steps[to]}.`;
      await runStepAction(run);
    } catch (err) {
      msg.textContent = err.message;
    }
  });

  // Execute: send the step's AI prompt (if any) to the Coworker chat. Prompt steps complete
  // only when the chat reports its turn finished; other steps complete immediately.
  nextBtn.addEventListener('click', async () => {
    try {
      const index = currentRun.current || 0;
      const prompt = currentRun.prompts?.[index];
      let run;
      if (prompt) {
        actions.setPrompt(`${prompt}\n\nPage: ${currentRun.page}`, { autoSend: true });
        if (canWatchChat) {
          waiting = true;
          nextBtn.disabled = true;
          run = { ...currentRun, awaiting: index };
          msg.textContent = 'Waiting for Coworker to finish…';
        } else {
          msg.textContent = 'Prompt sent to Coworker.';
        }
      }
      run = run || moveNext(currentRun);
      currentRun = run;
      await saveRun(context, actions, run);
      showRun(run);
      if (run.awaiting === undefined) await runStepAction(run);
    } catch (e) {
      waiting = false;
      msg.textContent = e.message;
    }
  });

  const onChatTurn = async (detail) => {
    const run = currentRun;
    if (!run || run.awaiting === undefined || run.awaiting !== (run.current || 0)) return;
    waiting = false;
    try {
      const cleared = { ...run, awaiting: undefined };
      if (detail.status !== 'completed') {
        await saveRun(context, actions, cleared);
        showRun(cleared);
        msg.textContent = `Coworker did not finish (${detail.status}). Execute the step again to retry.`;
        return;
      }
      const next = moveNext(cleared);
      await saveRun(context, actions, next);
      showRun(next);
      msg.textContent = 'Coworker finished.';
      await runStepAction(next);
    } catch (e) {
      msg.textContent = e.message;
    }
  };

  try {
    actions.subscribeChatTurnCompleted(onChatTurn);
    canWatchChat = true;
  } catch {
    canWatchChat = false;
  }

  try {
    const run = await getRun(context, actions);
    showRun(run);
    if (run) await runStepAction(run);
  } catch {
    showRun(null);
  }

  stopBtn.addEventListener('click', async () => {
    try {
      await deleteRun(context, actions);
      showRun(null);
      msg.textContent = 'Workflow stopped.';
    } catch (e) {
      msg.textContent = e.message;
    }
  });

  startBtn.addEventListener('click', async () => {
    const page = context.path || 'the current page';
    try {
      const wf = await loadWorkflow(context, actions, picker.value);
      const run = {
        workflow: wf.name || picker.value,
        slug: picker.value,
        page,
        steps: stepLabels(wf),
        prompts: stepPrompts(wf),
        emails: stepEmails(wf),
        messages: stepMessages(wf),
        approvers: stepApprovers(wf),
        current: 0,
        times: { 0: { started: new Date().toISOString() } },
        startedAt: new Date().toISOString(),
        startedBy: await getUser(token),
      };
      await saveRun(context, actions, run);
      showRun(run);
      msg.textContent = 'Workflow started.';
      await runStepAction(run);
    } catch (e) {
      msg.textContent = e.message;
    }
  });
}());

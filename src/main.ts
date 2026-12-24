import './style.css';
import { initialisePresentation, openDialog, closeDialog } from './presentation';
import { detectCapabilities } from './capabilities';
import { Controller, isLive } from './controller';
import { GpuEngine } from './engines/gpu';
import { MediaEngine } from './engines/media';
import { WorkerEngine } from './engines/worker';
import { IndexedSessionStore, TOTAL_SESSION_LIMIT } from './persistence';
import { clearOffline, prepareOffline } from './offline';
import { preset, requestedEngines, INPUT_BOUNDS, PROFILE_LABELS, PRESET_VERSION } from './profiles';
import {
  ENGINE_IDS,
  type Anomaly,
  type Capabilities,
  type EngineConfig,
  type EngineId,
  type Intensity,
  type ProfileId,
  type RunConfig,
  type Session,
} from './types';
import { WakeLock } from './wake-lock';
import { RunOwnership } from './ownership';
import { gapDuration, outcome, RATE_UNITS, rateChange } from './evidence';
import { canonical, parseRecipe, recipe, reportText, servingModeLabel } from './recipes';
import { Timeline } from './timeline';
import {
  describeSession,
  detectHelpOs,
  durationLabel,
  engineRow,
  errorText,
  fieldProblem,
  HELP_OS_ORDER,
  intensityLabel,
  recipeChanges,
  checkLabel,
  graphicsLabel,
  type FieldId,
  type HelpOs,
  formatTime,
  logWindow,
  logWindowText,
  plural,
  recordedAnomalies,
  timeLabel,
  slowdownNote,
  signedChange,
} from './session-view';

async function application(): Promise<void> {
  initialisePresentation();
  const element = <T extends HTMLElement>(id: string): T => {
    const n = document.getElementById(id);
    if (!n) throw new Error(`Missing UI element: ${id}`);
    return n as T;
  };
  const input = (id: string) => element<HTMLInputElement>(id),
    select = (id: string) => element<HTMLSelectElement>(id),
    button = (id: string) => element<HTMLButtonElement>(id);
  // Update text in place: WebKit drops a click when the pressed control's text
  // node is replaced between mousedown and mouseup, and render() runs every second.
  const setText = (node: Node, value: string) => {
    if (node.textContent === value) return;
    if (node.childNodes.length === 1 && node.firstChild!.nodeType === Node.TEXT_NODE)
      (node.firstChild as Text).data = value;
    else node.textContent = value;
  };
  const text = (id: string, value: string) => setText(element(id), value);
  const hidden = (id: string, value: boolean) => {
    element(id).hidden = value;
  };
  const CHANNEL_NAMES: Record<EngineId, string> = { cpu: 'CPU', gpu: 'GPU', memory: 'MEM', media: 'VID' };
  /** Number and unit as separate nodes so the unit can be set smaller and muted. */
  const measure = (node: HTMLElement, value: string, unit = '') => {
    const small = document.createElement('small');
    small.textContent = unit ? ` ${unit}` : '';
    node.replaceChildren(value, small);
  };
  const store = new IndexedSessionStore(),
    ownership = new RunOwnership();
  const simulation =
    import.meta.env.DEV && new URLSearchParams(location.search).get('sim') === '1'
      ? await import('./simulation')
      : undefined;
  const timescale = Math.max(1, Math.min(600, Number(new URLSearchParams(location.search).get('timescale')) || 600));
  const simClock = simulation?.simulatedClock(timescale);
  const engines = simulation
    ? ENGINE_IDS.map(id => new simulation.SimulatedEngine(id, simClock!))
    : [
        new WorkerEngine('cpu'),
        new GpuEngine(element<HTMLCanvasElement>('gpu-canvas')),
        new WorkerEngine('memory'),
        new MediaEngine(element('media-container')),
      ];
  const controller = new Controller(engines, store, simClock);
  if (simulation) {
    element('simulation-notice').hidden = false;
    text('simulation-notice', `SIMULATED · ${timescale}× virtual time · no physical workload or hardware evidence`);
    simulation.installSimulation(controller, engines as import('./simulation').SimulatedEngine[], simClock!, () =>
      ownership.release(),
    );
  }
  const wakeLock = new WakeLock(
    message => {
      text('wake-status', message);
      controller.recordEvent('wake-lock', message);
    },
    (acquired, lost) => controller.wakeLock(acquired, lost),
  );
  let capabilities: Capabilities | undefined,
    lockedTasks = 0,
    ready = false,
    starting = false,
    otherTab = false,
    storagePersistent = false,
    persistRequested = false,
    offlineReset = false;
  let tabState = '',
    renderedBusy = false,
    notesSession = '',
    lastUi = -Infinity,
    lastSummary = -Infinity,
    lastLogKey = '',
    lastAnomalyKey = '',
    selectedAnomaly: Anomaly | undefined,
    drawerAnomaly: Anomaly | undefined;
  let notesTimer: ReturnType<typeof setTimeout> | undefined,
    confirmAction: (() => void | Promise<void>) | undefined,
    pendingRecipe: RunConfig | undefined;
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const shownViews = new Map<EngineId, boolean>([
    ['gpu', false],
    ['media', false],
  ]);
  const cards = new Map<
    EngineId,
    {
      card: HTMLElement;
      value: HTMLElement;
      detail: HTMLElement;
      error: HTMLElement;
      rate: HTMLElement;
      delta: HTMLElement;
      canvas: HTMLCanvasElement;
    }
  >();
  const canvases = new Map<EngineId, HTMLCanvasElement>();
  for (const id of ENGINE_IDS) {
    const card = document.createElement('div');
    card.className = 'engine-card channel-row';
    card.dataset.engine = id;
    const title = document.createElement('h3');
    title.textContent = CHANNEL_NAMES[id];
    const value = document.createElement('strong');
    value.className = 'channel-state';
    value.textContent = 'Checking';
    const rate = document.createElement('span');
    rate.className = 'lane-rate num';
    const delta = document.createElement('span');
    delta.className = 'lane-delta num';
    const detail = document.createElement('p');
    detail.id = `${id}-detail`;
    detail.className = 'lane-total num';
    const error = document.createElement('p');
    error.id = `${id}-error`;
    error.className = 'engine-error';
    error.setAttribute('role', 'alert');
    error.hidden = true;
    const canvas = document.createElement('canvas');
    canvas.className = 'timeline-canvas';
    canvas.setAttribute('aria-hidden', 'true');
    const chart = document.createElement('div');
    chart.className = 'lane-chart';
    chart.append(canvas);
    card.append(title, value, rate, delta, detail, error, chart);
    element('engine-cards').append(card);
    cards.set(id, { card, value, detail, error, rate, delta, canvas });
    canvases.set(id, canvas);
  }
  const timeline = new Timeline(canvases, () => {
    if (controller.session) timeline.update(controller.session, selectedAnomaly?.t, true);
  });
  const descriptions: Record<ProfileId, string> = {
    combined: 'CPU, GPU, memory and local video together.',
    compute: 'CPU and GPU together.',
    dynamic: 'All four workloads, cycling emphasis each active minute.',
    cpu: 'Parallel computation.',
    gpu: 'Shader-intensive WebGL2 rendering.',
    memory: 'Bounded browser-buffer writing and verification.',
    media: 'Bundled local video decoding and playback.',
    endurance: 'Cycling workloads, with 24 hours selected.',
  };
  function durationMs(): number {
    return (
      (select('duration').value === 'custom' ? input('seconds').valueAsNumber : Number(select('duration').value)) * 1000
    );
  }
  function configuration(): RunConfig {
    const profile = select('profile').value as ProfileId;
    return {
      profile,
      presetVersion: PRESET_VERSION,
      durationMs: durationMs(),
      intensity: select('intensity').value as Intensity,
      seed: input('seed').valueAsNumber,
      engines: requestedEngines(profile),
      settings: {
        workers: input('workers').valueAsNumber,
        dutyCycle: input('duty').valueAsNumber / 100,
        resolution: input('resolution').valueAsNumber,
        complexity: input('complexity').valueAsNumber,
        passes: input('passes').valueAsNumber,
        memoryMiB: input('memory').valueAsNumber,
        memoryPattern: select('pattern').value as 'sequential' | 'random',
        churn: input('churn').checked,
        streams: input('streams').valueAsNumber,
      },
    };
  }
  function applySettings(s: EngineConfig): void {
    for (const [id, v] of Object.entries({
      workers: s.workers,
      duty: s.dutyCycle * 100,
      resolution: s.resolution,
      complexity: s.complexity,
      passes: s.passes,
      memory: s.memoryMiB,
      streams: s.streams,
    }))
      input(id).value = String(v);
    select('pattern').value = s.memoryPattern;
    input('churn').checked = s.churn;
  }
  function applyPreset(): void {
    applySettings(preset(select('intensity').value as Intensity, navigator.hardwareConcurrency || 2));
  }
  function applyConfiguration(c: RunConfig): void {
    select('profile').value = c.profile;
    select('intensity').value = c.intensity;
    select('duration').value = Array.from(select('duration').options).some(o => o.value === String(c.durationMs / 1000))
      ? String(c.durationMs / 1000)
      : 'custom';
    input('seconds').value = String(c.durationMs / 1000);
    input('seed').value = String(c.seed);
    applySettings(c.settings);
    render();
  }
  /** Marks invalid fields and returns the first reason Start is unavailable. */
  function fieldReason(): string {
    let first = '';
    for (const id of Object.keys(INPUT_BOUNDS) as FieldId[]) {
      const field = input(id),
        used = id !== 'seconds' || select('duration').value === 'custom',
        // An empty number field counts as valid to the browser.
        invalid = used && (!field.value || !field.validity.valid),
        reason = id === 'seconds' ? 'start-reason' : 'advanced-reason';
      field.setAttribute('aria-invalid', String(invalid));
      field.setAttribute('aria-describedby', invalid ? `${id}-range ${reason}` : `${id}-range`);
      if (invalid && !first) first = fieldProblem(id);
    }
    return first;
  }
  function showError(message = ''): void {
    text('error', message);
    hidden('error', !message);
    // A modal dialog covers the page banner, so repeat the message inside it.
    for (const node of document.querySelectorAll('.dialog-error')) node.remove();
    const open = document.querySelectorAll('dialog[open]');
    if (!message || !open.length) return;
    const p = document.createElement('p');
    p.className = 'error dialog-error';
    p.setAttribute('role', 'alert');
    p.textContent = message;
    open[open.length - 1].querySelector('.dialog-heading')!.after(p);
  }
  const emptyItem = (value: string) => {
    const li = document.createElement('li');
    li.className = 'list-empty';
    li.textContent = value;
    return li;
  };
  function setView(id: 'gpu' | 'media', shown: boolean, record = true): void {
    shownViews.set(id, shown);
    hidden(`${id}-cover`, shown);
    button(`${id}-view`).setAttribute('aria-expanded', String(shown));
    button(`${id}-view`).textContent = `${shown ? 'Hide' : 'Show'} ${id === 'media' ? 'video' : 'GPU'} preview`;
    const any = !!shownViews.get('gpu') || !!shownViews.get('media');
    button('previews-toggle').textContent = `Previews: ${any ? 'on' : 'off'}`;
    button('previews-toggle').setAttribute('aria-expanded', String(any));
    if (record)
      controller.recordEvent(
        'presentation',
        `${id === 'media' ? 'video' : 'GPU'} preview ${shown ? 'shown' : 'hidden'}.`,
      );
  }
  for (const id of ['gpu', 'media'] as const)
    button(`${id}-view`).addEventListener('click', () => setView(id, !shownViews.get(id)));
  button('previews-toggle').addEventListener('click', () => {
    const open = !!shownViews.get('gpu') || !!shownViews.get('media');
    setView('gpu', !open);
    setView('media', !open);
  });
  reducedMotion.addEventListener('change', event => {
    if (event.matches) {
      setView('gpu', false);
      setView('media', false);
    }
  });
  function preflight(): NonNullable<Session['preflight']> {
    if (!capabilities) return [];
    const selected = requestedEngines(select('profile').value as ProfileId);
    return Object.entries(capabilities)
      .filter(([id]) => id !== 'offline')
      .map(([check, c]) => ({
        check,
        result: (c.available ? 'pass' : selected.includes(check as EngineId) ? 'fail' : 'warn') as
          | 'pass'
          | 'warn'
          | 'fail',
        detail: c.graphics === undefined ? c.reason : `${c.reason} Graphics: ${graphicsLabel(c.graphics)}`,
      }))
      .concat([
        {
          check: 'storage persistence',
          result: storagePersistent ? 'pass' : 'warn',
          detail: storagePersistent
            ? 'Persistent storage granted; export important records anyway.'
            : 'Not granted or unavailable; browser storage may be evicted.',
        },
        {
          check: 'single-tab ownership',
          result: ownership.supported && !otherTab ? 'pass' : 'fail',
          detail: otherTab
            ? 'A session is running in another tab.'
            : ownership.supported
              ? 'Web Locks available; ownership is acquired at Start.'
              : 'Web Locks unavailable; cannot safely establish single-tab ownership.',
        },
      ]);
  }
  function renderList<T>(id: string, items: T[], build: (item: T) => HTMLElement): void {
    const node = element(id),
      key = JSON.stringify(items);
    if (node.dataset.key === key) return;
    node.dataset.key = key;
    node.replaceChildren(...items.map(build));
  }
  function fingerprintLabel(s: Session): string {
    return `${PROFILE_LABELS[s.config.profile]}, ${s.config.intensity === 'extra-high' ? 'Extra high' : s.config.intensity}, ${durationLabel(s.config.durationMs)}, seed ${s.config.seed}, hash ${s.fingerprint?.configHash.slice(0, 6) || 'Legacy'}`;
  }
  function renderAnomalies(s: Session): void {
    const all = s.anomalies || [],
      latest = all
        .filter(a => a.severity !== 'info')
        .slice(-5)
        .reverse();
    const renderList = (id: string, items: Anomaly[]) => {
      const list = element(id),
        focused = (document.activeElement as HTMLElement | null)?.dataset.anomaly;
      list.replaceChildren();
      if (!items.length) {
        const li = document.createElement('li');
        li.className = 'list-empty';
        li.textContent =
          s.schemaVersion === 1 ? 'Legacy record: anomaly evidence unavailable.' : 'No recorded anomalies.';
        list.append(li);
      }
      for (const a of items) {
        const li = document.createElement('li'),
          b = document.createElement('button');
        b.className = 'anomaly-item';
        b.dataset.severity = a.severity;
        b.dataset.anomaly = a.id;
        const cells: [string, string][] = [
          ['log-time', timeLabel(a.t, s)],
          ['log-mark', a.severity === 'critical' ? '⛔' : a.severity === 'warning' ? '▲' : '●'],
          ['log-channel', a.engine ? CHANNEL_NAMES[a.engine] : '—'],
          ['log-message', `${errorText(a.detail)}${a.count > 1 ? ` ×${a.count}` : ''}`],
        ];
        b.replaceChildren(
          ...cells.map(([className, value]) => {
            const span = document.createElement('span');
            span.className = className;
            span.textContent = value;
            return span;
          }),
        );
        b.setAttribute(
          'aria-label',
          `${a.severity} ${timeLabel(a.t, s)} ${a.engine || 'session'}: ${errorText(a.detail)}`,
        );
        b.addEventListener('click', () => {
          selectedAnomaly = a;
          if (isLive(s)) drawerAnomaly = a;
          renderDetail(s);
          timeline.update(s, a.t, true);
          if (isLive(s)) openDialog('full-log-dialog', b);
        });
        li.append(b);
        list.append(li);
        if (focused === a.id) b.focus();
      }
    };
    const key = JSON.stringify([s.id, s.status, all, select('severity-filter').value, select('engine-filter').value]);
    if (key !== lastAnomalyKey) {
      lastAnomalyKey = key;
      if (isLive(s)) renderList('anomaly-list', latest);
      else
        renderList(
          'review-anomaly-list',
          all
            .filter(
              a =>
                (select('severity-filter').value === 'all' || a.severity === select('severity-filter').value) &&
                (select('engine-filter').value === 'all' || a.engine === select('engine-filter').value),
            )
            .slice()
            .reverse(),
        );
    }
    renderDetail(s);
  }
  function renderDetail(s: Session): void {
    fillDetail(element('anomaly-detail'), s, selectedAnomaly);
    fillDetail(element('log-anomaly-detail'), s, drawerAnomaly);
  }
  function fillDetail(box: HTMLElement, s: Session, chosen?: Anomaly): void {
    box.replaceChildren();
    const a = s.anomalies?.find(item => item.id === chosen?.id);
    if (!a) return;
    const point = (s.checkpoints || []).reduce<
      Session['checkpoints'] extends (infer T)[] ? T | undefined : import('./types').Checkpoint | undefined
    >((best, p) => (!best || Math.abs(p.t - a.t) < Math.abs(best.t - a.t) ? p : best), undefined);
    const p = document.createElement('p');
    p.textContent = `${timeLabel(a.t, s)} · ${a.severity} · ${a.type.replace(/_/g, ' ')} · ${errorText(a.detail)} · ${a.clearedAt ? `cleared after ${formatTime(a.clearedAt - a.t)}` : 'not recorded as cleared'}${a.gapCause ? ` · ${a.gapCause.replace(/_/g, ' ')} (suspected)` : ''}`;
    box.append(p);
    const q = document.createElement('p');
    q.textContent = point
      ? `Nearest retained checkpoint: ${timeLabel(point.t, s)}, phase ${point.phase}; page ${point.visible ? 'visible' : 'hidden'}, wake lock ${point.wakeLock ? 'held' : 'not held'}. Rates: ${
          Object.entries(point.rates)
            .map(([id, rate]) => `${id} ${rate?.toFixed(1)} ${RATE_UNITS[id as EngineId]}`)
            .join(', ') || 'not yet sampled'
        }.`
      : 'No checkpoint snapshot retained for this anomaly.';
    box.append(q);
  }
  function updateFavicon(state: string): void {
    const c = document.createElement('canvas');
    c.width = c.height = 32;
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = getComputedStyle(document.documentElement).getPropertyValue(`--state-${state}`).trim();
    ctx.beginPath();
    ctx.arc(16, 16, 12, 0, Math.PI * 2);
    ctx.fill();
    (element('state-favicon') as unknown as HTMLLinkElement).href = c.toDataURL('image/png');
  }
  /** Tab title and icon are kept in step even while the page is hidden. */
  function syncTab(force = false): void {
    const { title, state } = describeSession(controller.session),
      key = `${controller.session?.status || 'ready'}-${state}`;
    if (document.title !== title) document.title = title;
    if (tabState !== key || force) {
      updateFavicon(state);
      tabState = key;
    }
  }
  function render(force = false): void {
    syncTab(force);
    if (document.hidden) return;
    renderedBusy = controller.busy;
    if (!simulation) {
      hidden('simulation-notice', !controller.session?.simulation);
      if (controller.session?.simulation)
        text('simulation-notice', 'SIMULATED RECORD · no physical workload or hardware evidence');
    }
    const active = document.activeElement as HTMLElement | null,
      focused = active && element('app').contains(active) ? active : null,
      s = controller.session,
      live = isLive(s),
      status = s?.status || 'ready',
      review = !!s && !live,
      view = live ? 'run' : review ? 'review' : 'setup';
    const changedView = element('app').dataset.view !== view;
    element('app').dataset.view = view;
    hidden('setup-view', view !== 'setup');
    hidden('view-title', view === 'setup');
    text('view-title', view === 'review' ? 'Run review' : 'Current run');
    hidden('session-view', view === 'setup');
    hidden('display-open', live || starting || controller.busy);
    element<HTMLFieldSetElement>('configuration').disabled = live || starting || !ready;
    element<HTMLFieldSetElement>('advanced-configuration').disabled = live || starting || !ready;
    const anomalies = s ? recordedAnomalies(s) : [],
      critical = anomalies.filter(a => a.severity === 'critical').length,
      summary = describeSession(s);
    text('session-status', ready ? summary.status : 'Checking capabilities');
    element('session-status').dataset.status = status;
    element('session-status').closest<HTMLElement>('.state-band')!.dataset.state = summary.state;
    text('critical-status', summary.alert);
    hidden('critical-status', !summary.alert);
    hidden('pause-banner', status !== 'paused' || s?.pauseReason === 'user');
    text('pause-reason', s?.gaps[s.gaps.length - 1]?.reason.replace(/Error: /g, '') || '');
    element('pause-banner').dataset.state = summary.state;
    button('banner-resume').disabled = controller.busy;
    hidden('heartbeat', !s);
    // A finished record has no running clock or ageing checkpoint.
    hidden('checkpoint-age', review);
    hidden('local-clock', review);
    text(
      'checkpoint-age',
      s?.lastHeartbeatAt
        ? `checkpoint ${Math.max(0, Math.floor((Date.now() - s.lastHeartbeatAt) / 1000))}s ago`
        : 'no checkpoint committed',
    );
    hidden('header-fingerprint', !s);
    text('header-fingerprint', s ? fingerprintLabel(s) : '');
    const duration = durationMs(),
      intensity = select('intensity').value as Intensity,
      selectedProfile = select('profile').value as ProfileId;
    text('profile-description', descriptions[selectedProfile]);
    hidden('custom-duration', select('duration').value !== 'custom');
    hidden('extra-high-warning', intensity !== 'extra-high');
    for (const b of element('intensity-segments').querySelectorAll<HTMLButtonElement>('button'))
      b.setAttribute('aria-pressed', String(b.dataset.intensity === intensity));
    for (const b of element('duration-chips').querySelectorAll<HTMLButtonElement>('button'))
      b.setAttribute('aria-pressed', String(b.dataset.duration === select('duration').value));
    const settings = configuration().settings;
    renderList(
      'resolved-summary',
      [
        ['CPU', 'Workers', String(settings.workers)],
        ['CPU', 'Requested duty', `${Math.round(settings.dutyCycle * 100)}%`],
        [
          'GPU',
          'Render',
          `${settings.resolution} px · ${settings.complexity} it · ${plural(settings.passes, 'pass', 'passes')}`,
        ],
        [
          'Memory',
          'Buffer',
          `${settings.memoryMiB} MiB · ${settings.memoryPattern === 'random' ? 'permuted' : 'sequential'}${settings.churn ? ' · churn' : ''}`,
        ],
        ['Video', 'Streams', String(settings.streams)],
        ['Run', 'Seed', input('seed').value],
      ],
      ([group, name, value]) => {
        const row = document.createElement('div'),
          label = document.createElement('span');
        label.textContent = `${group} ${name.toLowerCase()}`;
        row.append(label, value);
        return row;
      },
    );
    hidden(
      'preset-difference',
      canonical(settings) === canonical(preset(intensity, navigator.hardwareConcurrency || 2)),
    );
    const checks = preflight(),
      failure = checks.find(c => c.result === 'fail'),
      warnings = checks.filter(c => c.result === 'warn').length;
    text(
      'preflight-status',
      !ready
        ? 'Checking…'
        : failure
          ? otherTab
            ? 'Cannot start: another tab is running a session'
            : `Cannot start: ${checkLabel(failure.check)} unavailable`
          : warnings
            ? `△ ${plural(warnings, 'warning')}: ${checks
                .filter(c => c.result === 'warn')
                .map(c => checkLabel(c.check))
                .join(', ')}`
            : '✓ All checks passed',
    );
    renderList('preflight-list', ready ? checks : [], c => {
      const li = document.createElement('li');
      li.dataset.result = c.result;
      li.textContent = `${c.result === 'pass' ? '✓' : c.result === 'fail' ? '⛔' : '▲'} ${checkLabel(c.check)}`;
      li.title = c.detail;
      return li;
    });
    hidden('storage-warning', s ? s.capabilities.storage.available : capabilities?.storage.available !== false);
    const invalid = view === 'setup' ? fieldReason() : '';
    text('start-reason', invalid);
    hidden('start-reason', !invalid);
    text('advanced-reason', invalid);
    hidden('advanced-reason', !invalid);
    if (invalid) button('start').setAttribute('aria-describedby', 'start-reason');
    else button('start').removeAttribute('aria-describedby');
    button('save-recipe').disabled = !!invalid;
    hidden('start', view === 'review' || (live && status !== 'paused'));
    const length = duration > 0 && !invalid ? `${durationLabel(duration)} ` : '';
    text(
      'start',
      status === 'paused'
        ? '▶ Resume'
        : `▶ Start ${length}${PROFILE_LABELS[selectedProfile].replace(' stress', '')}, ${intensityLabel(intensity)}`,
    );
    button('start').disabled =
      !ready || starting || controller.busy || (!live && (!!failure || !!invalid)) || (live && status !== 'paused');
    hidden('pause', status !== 'running');
    button('pause').disabled = controller.busy;
    hidden('stop', !live);
    button('stop').disabled = controller.busy && status !== 'initialising';
    hidden('mark', !live || status === 'initialising');
    hidden('run-advanced', status !== 'paused');
    hidden('new-session', !review);
    button('new-session').disabled = controller.busy;
    hidden('same-recipe', !review);
    button('same-recipe').disabled = controller.busy;
    hidden('export', !s);
    hidden('export-report', !review || s?.schemaVersion !== 2);
    hidden('print-session', !review || s?.schemaVersion !== 2);
    hidden('copy-log-window', !review);
    button('export').disabled = !s;
    hidden('run-bottom', review);
    hidden('review-anomalies', !review);
    hidden('review-observation', !review);
    hidden('review-summary', !review);
    hidden('recovered-banner', status !== 'interrupted');
    const notes = element<HTMLTextAreaElement>('notes');
    notes.disabled = !s || s.schemaVersion === 1;
    if (s) {
      const home = element(review ? 'review-notes-home' : 'run-notes-home');
      // Moving the field out of an open drawer would drop its focus; move it after closing.
      const field = element('notes-field'),
        drawer = element<HTMLDialogElement>('full-log-dialog');
      if (field.parentElement !== home && !(drawer.open && drawer.contains(field))) home.append(field);
      if (notesSession !== s.id) {
        notes.value = s.notes;
        select('observation').value = s.observation?.tag || '';
        notesSession = s.id;
        selectedAnomaly = drawerAnomaly = undefined;
        lastLogKey = '';
      }
      select('observation').disabled = s.schemaVersion === 1;
      text('active-time', formatTime(s.observedActiveMs));
      if (!review) text('remaining-time', formatTime(s.config.durationMs - s.observedActiveMs));
      text('progress-percent', `${Math.min(100, Math.floor((s.observedActiveMs / s.config.durationMs) * 100))}%`);
      element<HTMLProgressElement>('progress').value = s.observedActiveMs / s.config.durationMs;
      text(
        'wall-time',
        `${formatTime(s.wallDurationMs)} · ${plural(s.gaps.length, 'gap')}${s.gaps.length ? ` (${formatTime(gapDuration(s))})` : ''}`,
      );
      text('remaining-label', review ? 'Planned' : 'Remaining');
      text('rate-heading', review ? 'Avg rate' : 'Rate');
      text('delta-heading', review ? 'Δ trend' : 'Δ base');
      if (review) text('remaining-time', formatTime(s.config.durationMs));
      text('phase', `${PROFILE_LABELS[s.config.profile]} · ${s.phase}`);
      text('local-clock', timeLabel(Date.now(), s));
      text(
        'checkpoint-status',
        s.lastCheckpointAt
          ? `Last committed checkpoint: ${timeLabel(s.lastCheckpointAt, s)}. Export important records.`
          : 'No committed checkpoint. Export before leaving.',
      );
      text(
        'recovered-summary',
        `Last heartbeat ${s.lastHeartbeatAt ? timeLabel(s.lastHeartbeatAt, s) : 'unknown (legacy)'}, ${formatTime(s.observedActiveMs)} into ${durationLabel(s.config.durationMs)}. It cannot be resumed.`,
      );
      if (review) {
        const key = JSON.stringify([
          s.id,
          s.status,
          s.observedActiveMs,
          s.gaps.length,
          anomalies.length,
          s.evidence?.verifyFailures,
          s.checkpointFailures,
        ]);
        if (element('review-summary').dataset.key !== key) {
          element('review-summary').dataset.key = key;
          const readout = (label: string, value: string, note = '') => {
            const node = document.createElement('div'),
              name = document.createElement('span'),
              strong = document.createElement('strong');
            node.className = 'readout';
            name.className = 'eyebrow';
            name.textContent = label;
            strong.textContent = value;
            node.append(name, strong);
            if (note) {
              const small = document.createElement('span');
              small.className = 'readout-note';
              small.textContent = note;
              node.append(small);
            }
            return node;
          };
          const build = document.createElement('p');
          build.className = 'review-build';
          build.textContent = `Recorded build ${s.buildId} · Serving mode: ${servingModeLabel(s.environment?.servingMode)}`;
          element('review-summary').replaceChildren(
            readout('Outcome', outcome(s), slowdownNote(s)),
            readout('Job reference', s.jobRef || 'Not supplied'),
            readout('Started', new Date(s.startedAt).toLocaleString()),
            readout('Gaps', `${s.gaps.length} · ${formatTime(gapDuration(s))}`),
            readout('Verify failures', String(s.evidence?.verifyFailures ?? 'not recorded (legacy)')),
            readout(
              'Anomalies',
              s.schemaVersion === 1
                ? 'not recorded (legacy)'
                : `${critical} critical · ${anomalies.length - critical} warning`,
            ),
            build,
          );
        }
      }
      for (const id of ENGINE_IDS) {
        const { card, value, detail, error, rate, delta } = cards.get(id)!,
          row = engineRow(s, id, review);
        card.hidden = !s.config.engines.includes(id);
        card.dataset.status = s.engines[id].status;
        value.textContent = row.state;
        text(error.id, row.error);
        error.hidden = !row.error;
        // An error takes the rate, change and total cells of its channel row.
        detail.hidden = rate.hidden = delta.hidden = !!row.error;
        measure(detail, ...row.total);
        measure(rate, ...row.rate);
        delta.textContent = row.delta;
        delta.title = row.deltaTitle;
        delta.dataset.trend = row.down ? 'down' : '';
      }
      renderAnomalies(s);
      timeline.update(s, selectedAnomaly?.t, force || changedView);
      if (force || performance.now() - lastSummary >= 30000) {
        lastSummary = performance.now();
        const body = element('timeline-summary').querySelector('tbody')!;
        body.replaceChildren();
        for (const id of s.config.engines) {
          const row = document.createElement('tr');
          for (const v of [
            id,
            cards.get(id)!.value.textContent!,
            cards.get(id)!.rate.textContent!,
            cards.get(id)!.delta.textContent!,
          ]) {
            const cell = document.createElement('td');
            cell.textContent = v;
            row.append(cell);
          }
          body.append(row);
        }
      }
      if (element<HTMLDialogElement>('full-log-dialog').open) {
        const key = `${s.id}-${s.logs.length}-${s.logs[s.logs.length - 1]?.at}-${s.truncatedLogs}`;
        if (key !== lastLogKey) {
          lastLogKey = key;
          const list = element('events');
          list.replaceChildren();
          for (const e of [...s.logs].reverse()) {
            const li = document.createElement('li');
            li.textContent = `${timeLabel(e.at, s)} · ${e.kind} · ${e.message}`;
            list.append(li);
          }
        }
      }
    }
    // Recovery and Delete all hold the same lock; only release run ownership outside them.
    if (!live && !controller.busy && !starting && !lockedTasks) {
      wakeLock.release();
      ownership.release();
    }
    // Never leave focus on a control this render removed, nor move it onto one that pauses a run.
    if (focused && !starting && (!focused.getClientRects().length || (focused as HTMLButtonElement).disabled)) {
      const next = button(review ? 'new-session' : 'start');
      if (!live && next.getClientRects().length && !next.disabled) next.focus();
      else element('session-status').focus();
    }
  }
  for (const option of Array.from(select('intensity').options)) {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.intensity = option.value;
    b.textContent = option.textContent;
    b.addEventListener('click', () => {
      select('intensity').value = option.value;
      applyPreset();
      render();
    });
    element('intensity-segments').append(b);
  }
  for (const option of Array.from(select('duration').options)) {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.duration = option.value;
    b.textContent = option.textContent;
    b.addEventListener('click', () => {
      select('duration').value = option.value;
      render();
      if (option.value === 'custom') input('seconds').focus();
    });
    element('duration-chips').append(b);
  }
  select('intensity').addEventListener('change', () => {
    applyPreset();
    render();
  });
  select('profile').addEventListener('change', () => {
    if (select('profile').value === 'endurance') select('duration').value = '86400';
    render();
  });
  select('duration').addEventListener('change', () => render());
  for (const id of [
    'seconds',
    'workers',
    'duty',
    'resolution',
    'complexity',
    'passes',
    'memory',
    'pattern',
    'streams',
    'churn',
    'seed',
  ])
    element(id).addEventListener('input', () => render());
  button('reset-preset').addEventListener('click', () => {
    applyPreset();
    render();
  });
  for (const [id, dialog] of [
    ['advanced-open', 'advanced-dialog'],
    ['run-advanced', 'advanced-dialog'],
    ['readiness-open', 'readiness-dialog'],
    ['unattended-open', 'unattended-dialog'],
    ['full-log-open', 'full-log-dialog'],
    ['review-log-open', 'full-log-dialog'],
  ] as const)
    button(id).addEventListener('click', () => {
      if (dialog === 'readiness-dialog') {
        const list = element('capabilities');
        list.replaceChildren();
        for (const c of preflight()) {
          const li = document.createElement('li');
          li.textContent = `${c.result === 'pass' ? '✓' : c.result === 'fail' ? '⛔' : '△'} ${checkLabel(c.check)}: ${c.detail}`;
          list.append(li);
        }
        text('offline-detail', element('offline-status').textContent || '');
      }
      if (dialog === 'full-log-dialog') drawerAnomaly = undefined;
      button('reset-preset').disabled = isLive(controller.session);
      openDialog(dialog, button(id));
      render();
    });
  function confirm(title: string, label: string, message: string, action: () => void | Promise<void>): void {
    confirmAction = action;
    text('confirm-title', title);
    text('confirm-message', message);
    text('confirm-action', label);
    openDialog('confirm-dialog');
    button('confirm-cancel').focus();
  }
  button('confirm-action').addEventListener('click', () => {
    const action = confirmAction;
    confirmAction = undefined;
    closeDialog('confirm-dialog');
    void Promise.resolve(action?.()).catch(e => showError(errorText(e)));
  });
  async function begin(): Promise<void> {
    showError();
    if (document.hidden) {
      showError('Make this page visible before starting or resuming.');
      return;
    }
    if (controller.session?.status === 'paused') {
      void wakeLock.acquire();
      await controller.resume();
      render();
      // Not on Pause: a bumped Space or Enter must not interrupt an unattended run.
      element('session-status').focus();
      return;
    }
    if (starting || isLive(controller.session)) return;
    starting = true;
    render();
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    try {
      if (!(await ownership.acquire(id))) throw new Error('A session is running in another tab.');
      if (capabilities!.storage.available) {
        const records = await store.list();
        if (records.length >= TOTAL_SESSION_LIMIT)
          throw new Error(
            '100 local records retained. Export/delete a record before starting another persisted session.',
          );
      }
      if (!persistRequested) {
        persistRequested = true;
        if (navigator.storage?.persist)
          void navigator.storage
            .persist()
            .then(result => {
              storagePersistent = result;
              if (controller.session) controller.session.preflight = preflight();
              render();
            })
            .catch(() => {});
      }
      void wakeLock.acquire();
      await controller.start(configuration(), capabilities!, false, {
        id,
        jobRef: input('job-ref').value,
        checklistAck: ['visible', 'power', 'sleep'].filter(x => input(`ack-${x}`).checked),
        preflight: preflight(),
        simulation: !!simulation,
        servingMode: import.meta.env.DEV ? 'development' : 'production',
      });
      if (controller.session?.status === 'running') {
        controller.recordEvent(
          'presentation',
          `Views: gpu ${shownViews.get('gpu') ? 'shown' : 'hidden'}, media ${shownViews.get('media') ? 'shown' : 'hidden'}.`,
        );
        if (document.hidden) controller.visibility(false);
      }
      if (controller.session?.status === 'failed')
        showError(
          errorText(
            controller.session.logs.find(e => e.kind === 'initialisation-error')?.message || 'Initialisation failed.',
          ),
        );
    } catch (e) {
      ownership.release();
      wakeLock.release();
      showError(errorText(e));
    } finally {
      starting = false;
      render(true);
      if (isLive(controller.session)) element('session-status').focus();
      else if (controller.session?.status === 'failed') button('new-session').focus();
    }
  }
  button('start').addEventListener('click', () => {
    void begin().catch(e => showError(errorText(e)));
  });
  button('banner-resume').addEventListener('click', () => {
    void begin().catch(e => showError(errorText(e)));
  });
  button('pause').addEventListener('click', () => {
    controller.pause();
    wakeLock.release();
    render();
    button('start').focus();
  });
  button('stop').addEventListener('click', () => {
    button('stop').focus();
    confirm(
      'Stop session?',
      'Stop now',
      'Stop this session and open its local review? This ends the current run.',
      async () => {
        await controller.stop();
        render(true);
        button('new-session').focus();
      },
    );
  });
  async function flushEdits(): Promise<void> {
    if (notesTimer) {
      clearTimeout(notesTimer);
      notesTimer = undefined;
      await controller.checkpoint();
    }
  }
  async function newSession(same = false): Promise<void> {
    await flushEdits();
    const old = controller.session?.config,
      id = controller.session?.id;
    controller.clearSession();
    if (id && capabilities?.storage.available)
      await store.dismissLatest(id).catch(() => {
        /* History remains; reload may reopen Review. */
      });
    // Setup stays as the technician left it; only per-job entries are cleared.
    if (same && old) applyConfiguration(old);
    input('job-ref').value = '';
    for (const id of ['ack-visible', 'ack-power', 'ack-sleep']) input(id).checked = false;
    showError();
    notesSession = '';
    render(true);
    if (button('start').disabled) element('session-status').focus();
    else button('start').focus();
  }
  button('new-session').addEventListener('click', () => {
    void newSession().catch(e => showError(errorText(e)));
  });
  button('same-recipe').addEventListener('click', () => {
    void newSession(true).catch(e => showError(errorText(e)));
  });
  button('mark').addEventListener('click', () => {
    input('mark-note').value = '';
    openDialog('mark-dialog');
    input('mark-note').focus();
  });
  button('save-mark').addEventListener('click', () => {
    controller.mark(input('mark-note').value);
    closeDialog('mark-dialog');
    render();
  });
  function download(value: string, name: string, type: string): void {
    const url = URL.createObjectURL(new Blob([value], { type })),
      a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  function exportJson(s: Session): void {
    download(JSON.stringify(s, null, 2), `stressy-${s.id}.json`, 'application/json');
  }
  button('export').addEventListener('click', () => {
    const s = controller.report();
    if (s) exportJson(s);
  });
  button('export-report').addEventListener('click', () => {
    const s = controller.report();
    if (s) download(reportText(s), `stressy-${s.id}-report.txt`, 'text/plain');
  });
  function preparePrint(): void {
    element('print-report').querySelector('pre')!.textContent = controller.session
      ? reportText(controller.report()!)
      : 'No session selected.';
  }
  window.addEventListener('beforeprint', preparePrint);
  button('print-session').addEventListener('click', () => {
    preparePrint();
    window.print();
  });
  function saveRecipe(c: RunConfig, version = __APP_VERSION__): void {
    download(JSON.stringify(recipe(c, version), null, 2), 'stressy-recipe.json', 'application/json');
  }
  button('save-recipe').addEventListener('click', () => saveRecipe(configuration()));
  button('import-recipe').addEventListener('click', () => input('recipe-file').click());
  async function importFile(file: File): Promise<void> {
    if (isLive(controller.session) || controller.session) throw new Error('Open Setup before importing a recipe.');
    if (file.size > 16384) throw new Error('Recipe exceeds 16 KiB.');
    const parsed = await parseRecipe(await file.text());
    pendingRecipe = parsed.config;
    showError();
    text('recipe-diff', recipeChanges(configuration(), parsed.config).join('\n') || 'No settings change.');
    openDialog('recipe-dialog');
  }
  input('recipe-file').addEventListener('change', () => {
    const file = input('recipe-file').files?.[0];
    if (file) void importFile(file).catch(e => showError(errorText(e)));
    input('recipe-file').value = '';
  });
  button('apply-recipe').addEventListener('click', () => {
    if (pendingRecipe) applyConfiguration(pendingRecipe);
    pendingRecipe = undefined;
    closeDialog('recipe-dialog');
  });
  window.addEventListener('dragover', e => {
    if (e.dataTransfer?.types.includes('Files')) e.preventDefault();
  });
  window.addEventListener('drop', e => {
    if (e.dataTransfer?.files.length) {
      e.preventDefault();
      void importFile(e.dataTransfer.files[0]).catch(x => showError(errorText(x)));
    }
  });
  function persistEdits(): void {
    if (notesTimer) clearTimeout(notesTimer);
    notesTimer = setTimeout(() => {
      notesTimer = undefined;
      void controller.checkpoint();
    }, 700);
  }
  element<HTMLTextAreaElement>('notes').addEventListener('input', e => {
    controller.setNotes((e.target as HTMLTextAreaElement).value);
    persistEdits();
  });
  select('observation').addEventListener('change', () => {
    if (!controller.session) return;
    const tag = select('observation').value;
    if (tag) controller.setObservation(tag as NonNullable<Session['observation']>['tag']);
    else delete controller.session.observation;
    persistEdits();
  });
  for (const id of ['severity-filter', 'engine-filter']) select(id).addEventListener('change', () => render());
  button('gaps-open').addEventListener('click', () => {
    const list = element('gap-list');
    list.replaceChildren();
    for (const gap of controller.session?.gaps || []) {
      const li = document.createElement('li');
      li.textContent = `${timeLabel(gap.startedAt, controller.session)} · ${gap.endedAt ? formatTime(Date.parse(gap.endedAt) - Date.parse(gap.startedAt)) : 'ongoing / unknown trailing time'} · ${gap.pauseReason || 'legacy'} · ${gap.reason}${gap.cause ? ` · ${gap.cause.replace(/_/g, ' ')} (suspected)` : ''}`;
      list.append(li);
    }
    if (!list.children.length) list.append(emptyItem('No recorded gaps.'));
    openDialog('gaps-dialog');
  });
  button('recovery-open').addEventListener('click', () => {
    const s = controller.session!;
    const list = element('recovery-list');
    list.replaceChildren();
    const last = s.checkpoints?.[s.checkpoints.length - 1];
    const known = [
      s.lastPageHideAt
        ? `A pagehide event was observed at ${timeLabel(s.lastPageHideAt, s)}; navigation, closure or suspension is possible.`
        : 'No clean shutdown was recorded. Power loss, kernel panic/restart, browser crash or force quit are possible; Stressy cannot tell these apart.',
      `Last committed heartbeat: ${s.lastHeartbeatAt ? new Date(s.lastHeartbeatAt).toLocaleString() : 'unknown (legacy)'}. The interval after it is unknown.`,
      last
        ? `Last-known page ${last.visible ? 'visible' : 'hidden'}, wake lock ${last.wakeLock ? 'held' : 'not held'}, phase ${last.phase}.`
        : 'No checkpoint snapshot retained.',
      ...s.effectiveEngines.map(
        id => `${id.toUpperCase()} last 30-minute trend: ${signedChange(rateChange(s, id, 900000))}`,
      ),
      `${(s.anomalies || []).filter(a => a.severity === 'critical' && a.t >= (s.lastHeartbeatAt || 0) - 600000).length} critical anomalies recorded in the final ten minutes.`,
      `Check system logs around the last heartbeat. Log window provides commands for macOS, Windows and Linux; Stressy has not read those logs.`,
    ];
    for (const value of known) {
      const li = document.createElement('li');
      li.textContent = value;
      list.append(li);
    }
    openDialog('recovery-dialog');
  });
  type HelpOsChoice = HelpOs | 'all';
  let activeLogWindow: ReturnType<typeof logWindow> | undefined,
    activeLogWindowAll = '';
  function setHelpOs(choice: HelpOsChoice): void {
    for (const b of document.querySelectorAll<HTMLButtonElement>('[data-os-switch]'))
      b.setAttribute('aria-pressed', String(b.dataset.os === choice));
    for (const item of document.querySelectorAll<HTMLElement>('[data-os-item]'))
      item.hidden = choice !== 'all' && item.dataset.os !== choice;
  }
  setHelpOs(detectHelpOs() || 'all');
  for (const b of document.querySelectorAll<HTMLButtonElement>('[data-os-switch]'))
    b.addEventListener('click', () => setHelpOs(b.dataset.os as HelpOsChoice));
  function copyFromButton(trigger: HTMLButtonElement, value: string, copiedLabel: string, fallback: string): void {
    const idleLabel = trigger.dataset.idleLabel || trigger.textContent || 'Copy';
    trigger.dataset.idleLabel = idleLabel;
    if (!navigator.clipboard) {
      showError(fallback);
      return;
    }
    void navigator.clipboard
      .writeText(value)
      .then(() => {
        trigger.textContent = copiedLabel;
        setTimeout(() => {
          trigger.textContent = idleLabel;
        }, 4000);
      })
      .catch(() => showError(fallback));
  }
  button('copy-log-window').addEventListener('click', () => {
    const s = controller.session!,
      t = selectedAnomaly?.t || s.lastHeartbeatAt || Date.parse(s.lastCheckpointAt || s.startedAt);
    activeLogWindow = logWindow(t);
    activeLogWindowAll = logWindowText(t);
    text('log-window-range', activeLogWindow.range);
    for (const os of HELP_OS_ORDER) text(`log-cmd-${os}`, activeLogWindow.commands[os]);
    openDialog('log-window-dialog', button('copy-log-window'));
  });
  for (const copyButton of document.querySelectorAll<HTMLButtonElement>('[data-copy-log]'))
    copyButton.addEventListener('click', () => {
      if (!activeLogWindow) return;
      const command = activeLogWindow.commands[copyButton.dataset.copyLog as HelpOs];
      copyFromButton(copyButton, command, 'Copied', 'Clipboard unavailable. Copy the command below.');
    });
  button('copy-log-all').addEventListener('click', () => {
    if (!activeLogWindowAll) return;
    copyFromButton(
      button('copy-log-all'),
      activeLogWindowAll,
      'Copied all',
      'Clipboard unavailable. Copy the commands below.',
    );
  });
  for (const copyButton of document.querySelectorAll<HTMLButtonElement>('[data-copy]'))
    copyButton.addEventListener('click', () => {
      const command = copyButton.dataset.copy!;
      copyFromButton(copyButton, command, 'Copied', `Clipboard unavailable. Copy ${command} from the checklist.`);
    });
  async function showSessions(): Promise<void> {
    const list = element('session-list');
    list.replaceChildren();
    if (!(await ownership.occupied().catch(() => true))) await controller.recoverHistory();
    const records = await store.list(),
      legacy = await store.legacy();
    for (const record of records) {
      const li = document.createElement('li'),
        title = document.createElement('strong');
      title.textContent = `${new Date(record.startedAt).toLocaleString()} · ${record.jobRef || 'No job reference'} · ${PROFILE_LABELS[record.config.profile]} / ${record.config.intensity}`;
      const p = document.createElement('p');
      p.textContent = [
        `${durationLabel(record.config.durationMs)} planned`,
        `${formatTime(record.observedActiveMs)} active`,
        outcome(record),
        slowdownNote(record),
        record.observation?.tag || 'No observation',
      ]
        .filter(Boolean)
        .join(' · ');
      const actions = document.createElement('div');
      actions.className = 'session-actions';
      const action = (label: string, callback: () => void | Promise<void>, disabled = false) => {
        const b = document.createElement('button');
        b.className = 'small';
        b.textContent = label;
        b.disabled = disabled;
        b.addEventListener('click', () => {
          void Promise.resolve(callback()).catch(e => showError(errorText(e)));
        });
        actions.append(b);
      };
      action(
        'Open',
        async () => {
          await flushEdits();
          const full = await store.get(record.id);
          if (full) {
            controller.openSession(full);
            closeDialog('sessions-dialog');
            render(true);
          }
        },
        isLive(controller.session) || otherTab,
      );
      action('Export JSON', async () => {
        const full = record.id === controller.session?.id ? controller.report() : await store.get(record.id);
        if (full) exportJson(full);
      });
      action('Export report', async () => {
        const full = await store.get(record.id);
        if (full) download(reportText(full), `stressy-${record.id}-report.txt`, 'text/plain');
      });
      action('Save recipe', () => saveRecipe(record.config, record.appVersion));
      action(
        'Delete',
        () =>
          confirm(
            'Delete local record?',
            'Delete',
            'Delete this local session and its retained evidence? Export it first if needed.',
            async () => {
              const index = Array.from(list.children).indexOf(li);
              await flushEdits();
              await store.delete(record.id);
              if (controller.session?.id === record.id) await newSession();
              await showSessions();
              // The pressed button is gone: continue at the row that took its place.
              const row = list.children[Math.min(index, list.children.length - 1)],
                next =
                  row?.querySelector<HTMLButtonElement>('button:enabled') ||
                  element('sessions-dialog').querySelector<HTMLButtonElement>('[data-close]')!;
              next.focus();
            },
          ),
        isLive(controller.session) || otherTab,
      );
      li.append(title, p, actions);
      list.append(li);
    }
    if (legacy) {
      const li = document.createElement('li');
      li.textContent = `Legacy · ${new Date(legacy.startedAt).toLocaleString()} · original schema-1 checkpoint`;
      const b = document.createElement('button');
      b.className = 'small';
      b.textContent = 'Export JSON';
      b.addEventListener('click', () => exportJson(legacy));
      li.append(b);
      list.append(li);
    }
    if (!list.children.length) list.append(emptyItem('No local sessions retained.'));
    const estimate = await navigator.storage?.estimate?.().catch(() => undefined);
    text(
      'storage-estimate',
      estimate?.usage !== undefined
        ? `Origin storage used ${(estimate.usage / 1048576).toFixed(1)} MiB (includes offline assets).`
        : 'Storage estimate unavailable.',
    );
    button('delete-all').disabled = isLive(controller.session) || otherTab;
    openDialog('sessions-dialog');
  }
  button('sessions-open').addEventListener('click', () => {
    void showSessions().catch(e => showError(`Cannot read local history: ${errorText(e)}`));
  });
  button('delete-all').addEventListener('click', () =>
    confirm(
      'Delete all local data?',
      'Delete all',
      'Delete all local session records and offline data for this origin? Export important records first.',
      async () => {
        lockedTasks++;
        try {
          if (!(await ownership.acquire('delete-data'))) throw new Error('Another tab is running.');
          await flushEdits();
          await store.clear();
          offlineReset = true;
          await clearOffline();
          if (capabilities)
            capabilities.offline = {
              available: false,
              reason: 'Offline assets cleared; reload online to prepare offline use.',
            };
          try {
            localStorage.removeItem('stressy-theme');
          } catch {}
          text('offline-status', 'Offline assets cleared; reload online to prepare offline use.');
          await newSession();
          await showSessions();
        } finally {
          lockedTasks--;
          ownership.release();
        }
      },
    ),
  );
  element('display-open').addEventListener('click', event => {
    if (isLive(controller.session) || starting || controller.busy) {
      event.preventDefault();
      return;
    }
    // Commit pending Review annotations before ordinary same-tab navigation.
    if (!event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      void flushEdits()
        .then(() => {
          location.assign('./display.html');
        })
        .catch(e => showError(errorText(e)));
    }
  });
  window.addEventListener('beforeunload', event => {
    if (isLive(controller.session)) {
      event.preventDefault();
      event.returnValue = '';
    }
  });
  document.addEventListener('visibilitychange', () => {
    controller.visibility(!document.hidden);
    if (document.hidden) wakeLock.release();
    else render(true);
  });
  window.addEventListener('pagehide', () => {
    controller.visibility(false, true);
    wakeLock.release();
  });
  document.addEventListener('keydown', event => {
    if (
      document.querySelector('dialog[open]') ||
      event.target instanceof HTMLInputElement ||
      event.target instanceof HTMLTextAreaElement ||
      event.target instanceof HTMLSelectElement
    )
      return;
    if (event.metaKey && event.key.toLowerCase() === 'e' && controller.session && !isLive(controller.session)) {
      event.preventDefault();
      button('export').click();
    }
  });
  controller.subscribe(() => {
    const status = controller.session?.status || 'ready';
    if (document.hidden) {
      syncTab();
      return;
    }
    // A settled Stop or completion enables Review's actions at once, not a second later.
    if (performance.now() - lastUi >= 1000 || !tabState.startsWith(`${status}-`) || renderedBusy !== controller.busy) {
      lastUi = performance.now();
      render();
    }
  });
  element('full-log-dialog').addEventListener('close', () => render(true));
  document.addEventListener('theme-change', () => {
    timeline.invalidate();
    render(true);
  });
  window.addEventListener('resize', () => {
    timeline.invalidate();
    render(true);
  });
  applyPreset();
  render();
  text('version', `v${__APP_VERSION__}`);
  setInterval(() => {
    if (!document.hidden) render();
  }, 1000);
  setInterval(() => {
    if (!isLive(controller.session) && !controller.busy && ready && !starting)
      void ownership
        .occupied()
        .then(occupied => {
          if (otherTab !== occupied) {
            otherTab = occupied;
            render();
          }
        })
        .catch(() => {
          otherTab = true;
          render();
        });
  }, 5000);
  void (async () => {
    capabilities = await detectCapabilities(engines, store);
    lockedTasks++;
    try {
      otherTab = await ownership.occupied();
      if (!otherTab) {
        if (ownership.supported && !(await ownership.acquire('recovery'))) otherTab = true;
        else {
          await controller.restore();
          ownership.release();
        }
      }
    } catch (e) {
      ownership.release();
      showError(`Local recovery unavailable: ${errorText(e)}`);
    } finally {
      lockedTasks--;
    }
    try {
      storagePersistent = navigator.storage?.persist
        ? await navigator.storage.persist()
        : (await navigator.storage?.persisted?.()) || false;
      persistRequested = !!navigator.storage?.persist;
    } catch {
      /* Warning retained. */
    }
    ready = true;
    render(true);
    if (location.hash === '#sessions') {
      button('sessions-open').focus();
      await showSessions().catch(e => showError(`Cannot read local history: ${errorText(e)}`));
      history.replaceState(null, '', location.pathname + location.search);
    }
    if (offlineReset) return;
    try {
      const message = await prepareOffline();
      if (offlineReset) return;
      capabilities.offline = { available: import.meta.env.PROD, reason: message };
      text('offline-status', message);
    } catch (e) {
      if (offlineReset) return;
      capabilities.offline = { available: false, reason: String(e) };
      text('offline-status', `Offline not ready: ${errorText(e)}`);
    }
  })();
}
void application();

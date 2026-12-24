import { INPUT_BOUNDS } from './profiles';

const HELP: Record<string, string> = {
  profile:
    'Combined runs all four workloads; CPU + GPU selects those two, and single-engine profiles isolate one. Dynamic and Endurance cycle emphasis every active minute; Endurance selects 24 hours. A selected unavailable engine prevents Start in this UI.',
  duration:
    'Choose 15 minutes to 24 hours, or Custom (1–86400 seconds). Only observed active time counts. Pauses and uncertain gaps are excluded, so wall time can be longer.',
  intensity:
    'Low leaves more room for other tasks; Medium is a balanced starting point. High requests heavier work; Extra high is the strongest bounded preset and may reduce responsiveness. Try a short run first. Changing intensity resets advanced settings. None of these is a measured utilisation percentage or a hardware verdict.',
  seconds:
    'The target observed active time, in whole seconds. Longer sessions run the same bounded work for longer; pauses do not count.',
  workers:
    'Parallel CPU workers performing integer and floating-point calculations. More workers request more parallel work and may reduce responsiveness. The preset uses the browser logical-processor hint, which does not identify physical cores.',
  duty: 'Requested CPU working time per cycle, in percent. The rest is a brief rest period. Higher values request more sustained computation; 100% is not a claim of native CPU utilisation. GPU-emphasis phases cap this at 25%.',
  resolution:
    'Width and height of the square GPU framebuffer, in pixels. More pixels increase shader work and graphics-buffer demand. The preview size stays compact; its displayed size does not set the workload.',
  complexity:
    'Iterations of the shader calculation for each pixel. More iterations request more GPU computation without raising visible brightness.',
  passes:
    'Rendering passes submitted per frame. More passes repeat GPU work. CPU-emphasis phases use one pass; browser scheduling still controls actual execution.',
  memory:
    'Size of browser buffers, in MiB (1 MiB = 1048576 bytes). Larger buffers do more bounded writing and verification. This is not physical RAM coverage or an allocation-exhaustion test.',
  pattern:
    'Sequential visits buffer locations in order. Seeded permutation visits them in a repeatable shuffled order, using the workload seed. Both write and verify patterns in the allocated browser buffers.',
  streams:
    'Number of simultaneous copies of the bundled local video. More streams request more decoding/playback work, without downloading remote media. Browser/OS choices determine decoding hardware.',
  churn:
    'Off keeps allocated memory buffers for reuse. On periodically releases and reallocates the bounded buffers. It may add allocation/collection work; browser reclamation can be delayed. Memory-burst phases enable this.',
  seed: 'A whole-number seed makes workload pattern choices repeatable. Reuse the same seed and resolved settings for comparisons. It does not make browser scheduling or hardware performance deterministic.',
  limits:
    'Stressy records browser workload execution. It cannot diagnose hardware, prove native utilisation or physical RAM coverage. Keep the page visible, use AC power and prevent sleep. Optional previews start covered; hiding a preview keeps its workload running.',
};

const focusReturn = new Map<HTMLDialogElement, HTMLElement>();
export function openDialog(id: string, trigger = document.activeElement as HTMLElement): void {
  const dialog = document.getElementById(id) as HTMLDialogElement;
  if (dialog.open) return;
  if (trigger) focusReturn.set(dialog, trigger);
  dialog.showModal();
}
/** The opener can disappear while a dialog is open, for example when a run ends. */
function focusFallback(): void {
  for (const id of ['new-session', 'full-log-open', 'start', 'session-status']) {
    const node = document.getElementById(id) as HTMLButtonElement | null;
    if (node?.getClientRects().length && !node.disabled) return node.focus();
  }
}
export function closeDialog(id: string): void {
  const dialog = document.getElementById(id) as HTMLDialogElement;
  const trigger = focusReturn.get(dialog);
  focusReturn.delete(dialog);
  dialog.querySelector('.dialog-error')?.remove();
  dialog.close();
  if (trigger?.isConnected && trigger.offsetParent && !(trigger as HTMLButtonElement).disabled) trigger.focus();
  else if (!document.querySelector('dialog[open]')) focusFallback();
  if (id === 'help-dialog')
    document.querySelectorAll('[aria-controls="help-dialog"]').forEach(b => b.setAttribute('aria-expanded', 'false'));
}
export function initialiseAppearance(): void {
  const toggle = document.querySelector<HTMLButtonElement>('#theme')!;
  const icons = {
    light:
      '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/>',
    dark: '<path d="M20.5 13.5A8.5 8.5 0 0 1 10.5 3.5a8.5 8.5 0 1 0 10 10Z"/>',
  };
  let preference: 'system' | 'light' | 'dark' = 'system';
  const system = matchMedia('(prefers-color-scheme: dark)');
  try {
    const saved = localStorage.getItem('stressy-theme');
    if (saved === 'light' || saved === 'dark') preference = saved;
  } catch {
    /* Optional preference. */
  }
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('viewBox', '0 0 24 24');
  icon.setAttribute('aria-hidden', 'true');
  icon.setAttribute('focusable', 'false');
  icon.setAttribute('fill', 'none');
  icon.setAttribute('stroke', 'currentColor');
  icon.setAttribute('stroke-width', '1.8');
  icon.setAttribute('stroke-linecap', 'round');
  icon.setAttribute('stroke-linejoin', 'round');
  toggle.append(icon);
  const effective = () => (preference === 'system' ? (system.matches ? 'dark' : 'light') : preference);
  const apply = () => {
    const mode = effective();
    document.documentElement.dataset.theme = mode;
    toggle.setAttribute('aria-checked', String(mode === 'dark'));
    toggle.title = `Switch to ${mode === 'dark' ? 'light' : 'dark'} appearance`;
    icon.innerHTML = icons[mode];
    document.dispatchEvent(new Event('theme-change'));
  };
  apply();
  system.addEventListener('change', apply);
  toggle.addEventListener('click', () => {
    preference = effective() === 'dark' ? 'light' : 'dark';
    apply();
    try {
      localStorage.setItem('stressy-theme', preference);
    } catch {
      /* Optional preference. */
    }
  });
}
export function initialisePresentation(): void {
  initialiseAppearance();
  for (const dialog of document.querySelectorAll<HTMLDialogElement>('dialog')) {
    dialog
      .querySelectorAll<HTMLButtonElement>('[data-close]')
      .forEach(b => b.addEventListener('click', () => closeDialog(dialog.id)));
    dialog.addEventListener('cancel', event => {
      event.preventDefault();
      closeDialog(dialog.id);
    });
    dialog.addEventListener('pointerdown', event => {
      if (event.target !== dialog) return;
      const r = dialog.getBoundingClientRect();
      if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom)
        closeDialog(dialog.id);
    });
  }
  const showHelp = (id: string, trigger: HTMLElement, label: string) => {
    document.getElementById('help-title')!.textContent = label;
    let range = '';
    if (id in INPUT_BOUNDS) {
      const [min, max, step] = INPUT_BOUNDS[id as keyof typeof INPUT_BOUNDS];
      range = `Range ${min}–${max}; step ${step}. `;
    }
    document.getElementById('help-content')!.textContent = range + HELP[id];
    trigger.setAttribute('aria-expanded', 'true');
    openDialog('help-dialog', trigger);
  };
  for (const [id] of Object.entries(HELP)) {
    if (id === 'limits') continue;
    const field = document.getElementById(id)! as HTMLInputElement;
    const label = document.querySelector<HTMLLabelElement>(`label[for="${id}"]`) || field.closest('label')!;
    const row = document.createElement('div');
    row.className = 'field-label';
    label.before(row);
    row.append(label);
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'help-trigger';
    trigger.id = `${id}-help`;
    trigger.textContent = 'ⓘ';
    trigger.setAttribute('aria-label', `Help: ${label.textContent!.trim()}`);
    trigger.setAttribute('aria-controls', 'help-dialog');
    trigger.setAttribute('aria-expanded', 'false');
    row.append(trigger);
    trigger.addEventListener('click', () => showHelp(id, trigger, label.textContent!.trim()));
    if (id in INPUT_BOUNDS) {
      const [min, max, step] = INPUT_BOUNDS[id as keyof typeof INPUT_BOUNDS];
      field.min = String(min);
      field.max = String(max);
      field.step = String(step);
      const hint = document.createElement('span');
      hint.className = 'range-hint';
      hint.id = `${id}-range`;
      hint.textContent = `${min}–${max} · step ${step}`;
      field.after(hint);
      field.setAttribute('aria-describedby', hint.id);
    }
  }
  for (const trigger of document.querySelectorAll<HTMLElement>('[data-help]'))
    trigger.addEventListener('click', () => showHelp(trigger.dataset.help!, trigger, 'Limits of browser evidence'));
}

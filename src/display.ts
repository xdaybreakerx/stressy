import './style.css';
import './display.css';
import { initialiseAppearance } from './presentation';
import { prepareOffline } from './offline';

const patterns = [
  { id: 'gray', label: 'Mid gray', description: 'Mid gray · RGB 128, 128, 128' },
  { id: 'white', label: 'White', description: 'White · RGB 255, 255, 255' },
  { id: 'black', label: 'Black', description: 'Black · RGB 0, 0, 0' },
  { id: 'red', label: 'Red', description: 'Red · RGB 255, 0, 0' },
  { id: 'green', label: 'Green', description: 'Green · RGB 0, 255, 0' },
  { id: 'blue', label: 'Blue', description: 'Blue · RGB 0, 0, 255' },
  { id: 'checkerboard', label: 'Checkerboard', description: 'Checkerboard · 64 CSS px squares, black / white' },
  {
    id: 'horizontal',
    label: 'Horizontal lines',
    description: 'Horizontal lines · 2 CSS px black lines every 32 CSS px on white',
  },
  {
    id: 'vertical',
    label: 'Vertical lines',
    description: 'Vertical lines · 2 CSS px black lines every 32 CSS px on white',
  },
];
const element = <T extends HTMLElement>(id: string) => document.getElementById(id)! as T;
const page = element('display-page'),
  surface = element('display-surface');
const selector = element<HTMLSelectElement>('display-pattern');
const toggle = element<HTMLButtonElement>('display-toggle');
const fullscreen = element<HTMLButtonElement>('display-fullscreen');
const cover = element('display-cover'),
  status = element('display-status');
const changeIntervalMs = 1000;
let index = 0,
  requested = false,
  changedAt = -Infinity;
let revealTimer: ReturnType<typeof setTimeout> | undefined;

initialiseAppearance();
for (const pattern of patterns) selector.add(new Option(pattern.label, pattern.id));
element('display-version').textContent = `Stressy ${__APP_VERSION__} · build ${__BUILD_ID__}`;
void prepareOffline()
  .then(message => {
    element('display-offline').textContent = message;
  })
  .catch(error => {
    element('display-offline').textContent = `Offline unavailable: ${String(error)}`;
  });

function coverPattern(): void {
  if (revealTimer !== undefined) clearTimeout(revealTimer);
  revealTimer = undefined;
  if (surface.dataset.covered === 'false') changedAt = performance.now();
  surface.dataset.covered = 'true';
  surface.setAttribute('aria-label', 'Pattern covered');
  cover.hidden = false;
}
function hidePattern(): void {
  requested = false;
  coverPattern();
  toggle.textContent = 'Show pattern';
  toggle.setAttribute('aria-expanded', 'false');
  cover.textContent = 'Pattern covered. Choose a pattern, then Show.';
  status.textContent = 'Pattern covered.';
  element('display-fullscreen-pattern').textContent = 'Covered';
}
function showPattern(): void {
  if (document.hidden) return;
  requested = true;
  if (revealTimer !== undefined) clearTimeout(revealTimer);
  toggle.textContent = 'Hide pattern';
  toggle.setAttribute('aria-expanded', 'true');
  const reveal = () => {
    if (!requested || document.hidden) return;
    const remaining = changeIntervalMs - (performance.now() - changedAt);
    if (remaining > 0) {
      revealTimer = setTimeout(reveal, remaining);
      return;
    }
    revealTimer = undefined;
    if (surface.dataset.covered === 'true' || surface.dataset.pattern !== patterns[index].id) {
      changedAt = performance.now();
      surface.dataset.pattern = patterns[index].id;
      surface.dataset.covered = 'false';
    }
    surface.setAttribute('aria-label', patterns[index].description);
    cover.hidden = true;
    status.textContent = `Showing ${patterns[index].label}.`;
    element('display-fullscreen-pattern').textContent = `${patterns[index].label} · ${index + 1} / ${patterns.length}`;
  };
  reveal();
}
function choosePattern(next: number): void {
  index = (next + patterns.length) % patterns.length;
  selector.value = patterns[index].id;
  element('display-description').textContent = patterns[index].description;
  element('display-position').textContent = `${index + 1} / ${patterns.length}`;
  if (requested) showPattern();
}
selector.addEventListener('change', () => choosePattern(selector.selectedIndex));
element('display-previous').addEventListener('click', () => choosePattern(index - 1));
element('display-next').addEventListener('click', () => choosePattern(index + 1));
element('display-fullscreen-next').addEventListener('click', () => {
  choosePattern(index + 1);
  if (!requested) showPattern();
});
toggle.addEventListener('click', () => {
  if (requested) hidePattern();
  else showPattern();
});

// Safari at the supported floor can expose the prefixed Fullscreen API.
type FullscreenPage = HTMLElement & { webkitRequestFullscreen?: () => void | Promise<void> };
type FullscreenDocument = Document & {
  webkitFullscreenElement?: Element;
  webkitExitFullscreen?: () => void | Promise<void>;
};
const fullscreenDocument = document as FullscreenDocument;
const fullscreenPage = page as FullscreenPage;
const activeFullscreen = () => document.fullscreenElement || fullscreenDocument.webkitFullscreenElement;
const requestFullscreen = page.requestFullscreen || fullscreenPage.webkitRequestFullscreen;
const exitFullscreen = document.exitFullscreen || fullscreenDocument.webkitExitFullscreen;
fullscreen.disabled = !requestFullscreen || !exitFullscreen;
if (fullscreen.disabled) fullscreen.textContent = 'Full screen unavailable';
function fullscreenChanged(): void {
  const active = !!activeFullscreen();
  page.dataset.fullscreen = String(active);
  if (active && !requested) showPattern();
  (active ? element('display-fullscreen-next') : fullscreen).focus();
}
document.addEventListener('fullscreenchange', fullscreenChanged);
document.addEventListener('webkitfullscreenchange', fullscreenChanged);
async function leaveFullscreen(): Promise<void> {
  if (activeFullscreen()) await exitFullscreen?.call(document);
}
function changeFullscreen(): void {
  const error = element('display-fullscreen-error');
  error.hidden = true;
  // Call while user activation is live, before awaiting any work.
  try {
    const operation = activeFullscreen() ? exitFullscreen!.call(document) : requestFullscreen!.call(page);
    void Promise.resolve(operation).catch(() => {
      error.textContent =
        'Full screen could not be changed. Continue in this window or use the browser’s full screen control.';
      error.hidden = false;
    });
  } catch {
    error.textContent =
      'Full screen could not be changed. Continue in this window or use the browser’s full screen control.';
    error.hidden = false;
  }
}
fullscreen.addEventListener('click', changeFullscreen);
element('display-fullscreen-exit').addEventListener('click', changeFullscreen);
element('display-exit').addEventListener('click', () => {
  hidePattern();
});
element('sessions-open').addEventListener('click', () => {
  hidePattern();
  location.assign('./#sessions');
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    event.preventDefault();
    hidePattern();
    void leaveFullscreen().catch(() => {
      /* Browser controls remain available. */
    });
    return;
  }
  if (
    event.target instanceof HTMLSelectElement ||
    event.target instanceof HTMLInputElement ||
    event.altKey ||
    event.ctrlKey ||
    event.metaKey ||
    event.shiftKey
  )
    return;
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    event.preventDefault();
    if (!event.repeat) choosePattern(index + (event.key === 'ArrowRight' ? 1 : -1));
  }
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) hidePattern();
});
window.addEventListener('pagehide', hidePattern);
window.addEventListener('pageshow', hidePattern);
matchMedia('(prefers-reduced-motion: reduce)').addEventListener('change', hidePattern);

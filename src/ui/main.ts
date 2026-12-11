/** The page: a queue of dropped recordings, one worker per recording, and finished files to save or drag out. */
import './style.css';
import singleJs from '@ffmpeg/core?url';
import singleWasm from '@ffmpeg/core/wasm?url';
import threadedJs from '@ffmpeg/core-mt?url';
import threadedWasm from '@ffmpeg/core-mt/wasm?url';
import threadedWorker from '@ffmpeg/core-mt/worker?url';
import { BYTES_PER_MB, formatClock, formatMegabytes } from '../core/format.ts';
import type { CoreUrls, JobMessage, JobRequest, Run } from '../worker/protocol.ts';
import { type Claim, claim, sweep } from './outputs.ts';

type State = 'waiting' | 'reading' | 'loading' | 'converting' | 'done' | 'failed';

const DEFAULT_PRESET = 'medium';
const DEFAULT_CRF = 16;
const MIN_CRF = 0;
const MAX_CRF = 35;
const KBPS_PER_MBPS = 1000;
// Beyond ~16 threads on 640x480, x264 gains little while each extra thread spawns a Wasm worker.
const MAX_THREADS = 16;
const DEFAULT_THREADS = 4;
const ETA_MIN_ELAPSED_SECONDS = 1.5; // wait before showing speed/ETA so initial spikes settle
const ETA_MIN_PROGRESS = 0.02;
const SAVE_ALL_STAGGER_MS = 300;     // space out downloads so browsers prompt once for multiple files

interface EncodeConfig {
  crf: number;
  bitrate: number | null;
  maxBytes: number | null;
}

interface Job {
  file: File;
  state: State;
  worker: Worker | null;
  /** Settings snapshot captured when this job last started. */
  config: EncodeConfig | null;
  /** Whether current form settings differ from `config` (tracks when actions need re-rendering). */
  dirty: boolean;
  /** Maximum output size in bytes, or null. */
  limit: number | null;
  /** Current encoder pass and when it started. */
  run: Run;
  runStarted: number;
  /** From the worker's plan. */
  frames: number;
  seconds: number;
  describe: string;
  started: number;
  /** The file the video is written to, or null while there is none or the video is kept in memory. */
  output: Claim | null;
  url: string | null;
  name: string;
  row: HTMLLIElement;
  status: HTMLParagraphElement;
  bar: HTMLProgressElement;
  actions: HTMLDivElement;
  extra: HTMLDivElement;
}

const absolute = (url: string) => new URL(url, location.href).href;
const cores: CoreUrls = {
  single: { js: absolute(singleJs), wasm: absolute(singleWasm) },
  threaded: { js: absolute(threadedJs), wasm: absolute(threadedWasm), worker: absolute(threadedWorker) },
};

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const drop = $<HTMLElement>('drop');
const choose = $<HTMLButtonElement>('choose');
const picker = $<HTMLInputElement>('files');
const crfSelect = $<HTMLSelectElement>('crf');
const bitrateSelect = $<HTMLSelectElement>('bitrate');
const limitSelect = $<HTMLSelectElement>('limit');
const list = $<HTMLUListElement>('jobs');
const results = $<HTMLElement>('results');
const saveAll = $<HTMLButtonElement>('save-all');
const notice = $<HTMLParagraphElement>('notice');

const canThread = self.crossOriginIsolated === true && typeof SharedArrayBuffer !== 'undefined';
const threads = canThread ? Math.min(navigator.hardwareConcurrency || DEFAULT_THREADS, MAX_THREADS) : 1;
if (!canThread) {
  notice.textContent =
    'Running single-threaded because this page was served without cross-origin isolation headers. ' +
    'Conversion still works, just slower.';
  notice.hidden = false;
}

const jobs: Job[] = [];
let running: Job | null = null;

function createEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className = '',
  text = '',
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function formatMegabits(kbps: number): string {
  const mbps = Number((kbps / KBPS_PER_MBPS).toFixed(2));
  return `${mbps} Mbps`;
}

/** Positive numeric value of an optional dropdown, or null when unset. */
function positive(select: HTMLSelectElement): number | null {
  const value = Number(select.value);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function add(files: Iterable<File>): void {
  for (const file of files) {
    const row = createEl('li', 'job');
    const head = createEl('div', 'job-head');
    const name = createEl('div', 'job-name', file.name);
    name.append(' ', createEl('span', 'job-size', formatMegabytes(file.size)));
    const actions = createEl('div', 'job-actions');
    head.append(name, actions);
    const status = createEl('p', 'job-status', 'Queued');
    const bar = createEl('progress');
    bar.max = 1;
    bar.value = 0;
    bar.hidden = true;
    const extra = createEl('div');
    row.append(head, status, bar, extra);
    list.append(row);

    const job: Job = {
      file,
      state: 'waiting',
      worker: null,
      config: null,
      dirty: false,
      limit: null,
      run: { kind: 'encode' },
      runStarted: 0,
      frames: 0,
      seconds: 0,
      describe: '',
      started: 0,
      output: null,
      url: null,
      name: '',
      row,
      status,
      bar,
      actions,
      extra,
    };
    jobs.push(job);
    renderActions(job);
  }
  results.hidden = jobs.length === 0;
  next();
}

function currentConfig(): EncodeConfig {
  const rawCrf = Number(crfSelect.value);
  const crf =
    crfSelect.value !== '' && Number.isFinite(rawCrf)
      ? Math.max(MIN_CRF, Math.min(MAX_CRF, Math.round(rawCrf)))
      : DEFAULT_CRF;

  const customMbps = positive(bitrateSelect);
  const bitrate = customMbps === null ? null : Math.round(customMbps * KBPS_PER_MBPS);

  const limitMb = positive(limitSelect);
  const maxBytes = limitMb === null ? null : Math.round(limitMb * BYTES_PER_MB);
  return { crf, bitrate, maxBytes };
}

function settingsChanged(job: Job): boolean {
  if (!job.config || job.state === 'waiting') return false;
  const cur = currentConfig();
  if (cur.bitrate !== job.config.bitrate) return true;
  if (cur.maxBytes !== job.config.maxBytes) return true;
  return cur.bitrate === null && cur.crf !== job.config.crf;
}

function makeButton(label: string, action: () => void, extraClass = ''): HTMLButtonElement {
  const className = extraClass ? `button ${extraClass}` : 'button';
  const node = createEl('button', className, label);
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}

function makeSaveLink(job: Job): HTMLAnchorElement {
  // Clicking downloads the file; dragging it to a folder works where supported (Chromium).
  const save = createEl('a', 'button primary', 'Save');
  save.href = job.url!;
  save.download = job.name;
  save.draggable = true;
  save.title = `Click to save ${job.name}, or drag it straight into a folder`;
  save.addEventListener('dragstart', (event) => {
    event.dataTransfer?.setData('DownloadURL', `video/mp4:${job.name}:${job.url}`);
  });
  return save;
}

function renderActions(job: Job): void {
  const dirty = settingsChanged(job);
  job.dirty = dirty;
  const nodes: HTMLElement[] = [];

  switch (job.state) {
    case 'waiting':
      nodes.push(makeButton('Remove', () => remove(job)));
      break;
    case 'reading':
    case 'loading':
    case 'converting':
      if (dirty) nodes.push(makeButton('Cancel & re-encode', () => reencode(job), 'reencode'));
      nodes.push(makeButton('Cancel', () => remove(job)));
      break;
    case 'done':
      if (job.url) nodes.push(makeSaveLink(job));
      if (dirty) nodes.push(makeButton('Re-encode', () => reencode(job), 'reencode'));
      nodes.push(makeButton('Remove', () => remove(job)));
      break;
    case 'failed':
      if (dirty) nodes.push(makeButton('Re-encode', () => reencode(job), 'reencode'));
      nodes.push(makeButton('Remove', () => remove(job)));
      break;
  }

  job.actions.replaceChildren(...nodes);
}

function refreshDirtyActions(): void {
  for (const job of jobs) {
    if (settingsChanged(job) !== job.dirty) renderActions(job);
  }
}

/** Lets go of the job's video: its object URL and the file it was written to. */
function dropOutput(job: Job): void {
  if (job.url) {
    URL.revokeObjectURL(job.url);
    job.url = null;
  }
  job.output?.release();
  job.output = null;
}

function reencode(job: Job): void {
  const wasRunning = running === job;
  job.worker?.terminate();
  job.worker = null;
  dropOutput(job);
  job.row.classList.remove('done', 'failed');
  job.extra.replaceChildren();
  job.bar.hidden = true;
  job.bar.value = 0;
  job.name = '';
  job.config = null;
  job.dirty = false;
  job.state = 'waiting';
  job.status.textContent = 'Queued';
  if (wasRunning) running = null;
  renderActions(job);
  refreshSaveAll();
  if (wasRunning) {
    running = job;
    start(job);
    return;
  }
  next();
}

function remove(job: Job): void {
  job.worker?.terminate();
  job.worker = null;
  dropOutput(job);
  job.row.remove();
  jobs.splice(jobs.indexOf(job), 1);
  results.hidden = jobs.length === 0;
  if (running === job) running = null;
  refreshSaveAll();
  next();
}

function next(): void {
  if (running) return;
  const job = jobs.find((j) => j.state === 'waiting');
  if (!job) return;
  running = job;
  start(job);
}

function start(job: Job): void {
  const cfg = currentConfig();
  job.config = cfg;
  job.limit = cfg.maxBytes;
  job.state = 'reading';
  job.status.textContent = 'Reading file…';
  job.bar.hidden = false;
  job.bar.removeAttribute('value');
  renderActions(job);

  let worker: Worker;
  try {
    worker = new Worker(new URL('../worker/worker.ts', import.meta.url), { type: 'module' });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    fail(job, `Your browser couldn't start the converter worker (${detail}).`, '');
    return;
  }
  job.worker = worker;
  worker.onmessage = (event: MessageEvent<JobMessage>) => {
    if (job.worker === worker) handle(job, event.data);
  };
  worker.onerror = (event) => {
    if (job.worker === worker) {
      fail(job, `The converter stopped unexpectedly (${event.message || 'unknown error'}).`, '');
    }
  };
  void claim().then((output) => {
    // The job may have been removed or restarted while the name was being claimed.
    if (job.worker !== worker) {
      output?.release();
      return;
    }
    job.output = output;
    const request: JobRequest = {
      file: job.file,
      crf: cfg.crf,
      bitrate: cfg.bitrate,
      maxBytes: cfg.maxBytes,
      preset: DEFAULT_PRESET,
      threads,
      cores,
      output: output?.name ?? null,
    };
    worker.postMessage(request);
  });
}

function handle(job: Job, message: JobMessage): void {
  switch (message.type) {
    case 'reading':
      job.bar.value = message.total ? message.done / message.total : 0;
      break;
    case 'loading':
      job.state = 'loading';
      job.status.textContent = 'Loading FFmpeg…';
      job.bar.removeAttribute('value');
      break;
    case 'plan': {
      job.state = 'converting';
      job.frames = message.frames;
      job.seconds = message.seconds;
      job.started = performance.now();
      const fps = Number(message.rate.toFixed(2));
      job.describe = `${message.width}×${message.height}, ${fps} fps, ${formatClock(message.seconds)}`;
      job.status.textContent = 'Converting…';
      job.bar.value = 0;
      const details = createEl('details');
      details.append(createEl('summary', '', 'Recording details'), createEl('pre', '', message.summary));
      job.extra.replaceChildren(details);
      if (message.note) job.extra.prepend(createEl('p', 'job-note', message.note));
      break;
    }
    case 'run':
      job.run = message.run;
      job.runStarted = performance.now();
      job.bar.value = 0;
      job.status.textContent = `${doing(job)}…`;
      break;
    case 'progress': {
      const share = job.frames ? message.frames / job.frames : 0;
      const elapsed = (performance.now() - job.runStarted) / 1000; // ms to s
      job.bar.value = share;
      if (share >= 1) {
        job.status.textContent =
          job.run.kind === 'measure' ? 'Pass 1 of 2: finishing analysis…' : 'Finalizing MP4…';
        break;
      }
      let text = `${doing(job)}… ${Math.floor(share * 100)}%`;
      if (elapsed > ETA_MIN_ELAPSED_SECONDS && share > ETA_MIN_PROGRESS) {
        const speed = ((share * job.seconds) / elapsed).toFixed(1);
        const remaining = formatClock((elapsed * (1 - share)) / share);
        text += ` · ${speed}× real-time · ~${remaining} left`;
      }
      job.status.textContent = text;
      break;
    }
    case 'done':
      finish(job, message.video, message.name, message.bitrate);
      break;
    case 'error':
      fail(job, message.message, message.log);
      break;
  }
}

/** Label for the active encoding pass, placed before the progress percentage. */
function doing(job: Job): string {
  const { run, limit } = job;
  if (limit === null) return 'Converting';
  if (run.kind === 'measure') return 'Pass 1 of 2: analyzing';
  if (run.kind === 'encode') return `Pass 2 of 2: encoding (already fits under ${formatMegabytes(limit)})`;
  if (run.attempt === 1) {
    return `Pass 2 of 2: encoding at ${formatMegabits(run.bitrate)} to fit under ${formatMegabytes(limit)}`;
  }
  return `Still over ${formatMegabytes(limit)} — retrying at ${formatMegabits(run.bitrate)}`;
}

function settle(job: Job): void {
  job.worker?.terminate();
  job.worker = null;
  job.bar.hidden = true;
  if (running === job) running = null;
  next();
}

function finish(job: Job, video: Blob, name: string, bitrate: number | null): void {
  const took = (performance.now() - job.started) / 1000; // ms to s
  job.state = 'done';
  job.row.classList.add('done');
  job.name = name;
  job.url = URL.createObjectURL(video);
  const fitted =
    bitrate !== null && job.limit !== null
      ? ` (${formatMegabits(bitrate)} to fit ${formatMegabytes(job.limit)})`
      : '';
  job.status.textContent =
    `${job.describe} · ${formatMegabytes(video.size)}${fitted} · done in ${formatClock(took)}`;

  renderActions(job);
  refreshSaveAll();
  settle(job);
}

function fail(job: Job, message: string, log: string): void {
  job.state = 'failed';
  job.row.classList.add('failed');
  job.status.textContent = `Failed: ${message}`;
  if (log) {
    const details = createEl('details');
    details.append(createEl('summary', '', 'FFmpeg log'), createEl('pre', '', log));
    job.extra.append(details);
  }
  renderActions(job);
  settle(job);
  dropOutput(job);
}

function refreshSaveAll(): void {
  saveAll.hidden = jobs.filter((j) => j.state === 'done').length < 2;
}

saveAll.addEventListener('click', () => {
  jobs
    .filter((j) => j.state === 'done')
    .forEach((job, i) => {
      setTimeout(() => {
        job.actions.querySelector<HTMLAnchorElement>('a[download]')?.click();
      }, i * SAVE_ALL_STAGGER_MS);
    });
});

// Files can be dropped anywhere on the page.
let depth = 0;
const hasFiles = (event: DragEvent) => Array.from(event.dataTransfer?.types ?? []).includes('Files');
window.addEventListener('dragenter', (event) => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  depth++;
  drop.classList.add('over');
});
window.addEventListener('dragover', (event) => {
  if (hasFiles(event)) event.preventDefault();
});
window.addEventListener('dragleave', (event) => {
  if (!hasFiles(event)) return;
  depth = Math.max(0, depth - 1);
  if (!depth) drop.classList.remove('over');
});
window.addEventListener('drop', (event) => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  depth = 0;
  drop.classList.remove('over');
  if (event.dataTransfer) add(event.dataTransfer.files);
});

choose.addEventListener('click', () => picker.click());
picker.addEventListener('change', () => {
  if (picker.files) add(picker.files);
  picker.value = '';
});
$<HTMLFormElement>('settings').addEventListener('submit', (event) => event.preventDefault());

// A custom bitrate overrides Quality.
const onSettingsChange = () => {
  crfSelect.disabled = positive(bitrateSelect) !== null;
  refreshDirtyActions();
};
crfSelect.addEventListener('change', onSettingsChange);
bitrateSelect.addEventListener('change', onSettingsChange);
limitSelect.addEventListener('change', onSettingsChange);
onSettingsChange();

// Videos written by tabs that have since closed.
void sweep();

window.addEventListener('beforeunload', (event) => {
  if (running) event.preventDefault();
});

/** The page: a queue of dropped recordings, one worker per recording, and finished files to save or drag out. */
import './style.css';
import coreJs from '@ffmpeg/core?url';
import coreWasm from '@ffmpeg/core/wasm?url';
import { type Codec, presetBitrate, probeCodecs, type Quality, type SupportedCodec } from '../core/codecs.ts';
import type { CoreUrl, JobMessage, JobRequest, Run } from '../worker/protocol.ts';

type State = 'waiting' | 'reading' | 'loading' | 'converting' | 'done' | 'failed';

interface EncodeConfig {
  codec: Codec;
  bitrate: number;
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
  /** Codec label captured when conversion started. */
  codecLabel: string;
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
  url: string | null;
  name: string;
  row: HTMLLIElement;
  status: HTMLParagraphElement;
  bar: HTMLProgressElement;
  actions: HTMLDivElement;
  extra: HTMLDivElement;
}

const absolute = (url: string) => new URL(url, location.href).href;
const core: CoreUrl = { js: absolute(coreJs), wasm: absolute(coreWasm) };

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const drop = $<HTMLElement>('drop');
const choose = $<HTMLButtonElement>('choose');
const picker = $<HTMLInputElement>('files');
const codecSelect = $<HTMLSelectElement>('codec');
const qualitySelect = $<HTMLSelectElement>('quality');
const bitrateInput = $<HTMLInputElement>('bitrate');
const limitInput = $<HTMLInputElement>('limit');
const list = $<HTMLUListElement>('jobs');
const results = $<HTMLElement>('results');
const saveAll = $<HTMLButtonElement>('save-all');
const notice = $<HTMLParagraphElement>('notice');

const jobs: Job[] = [];
let running: Job | null = null;
let supportedCodecs: SupportedCodec[] = [];
let probed = false;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function megabytes(bytes: number): string {
  const mb = bytes / 1e6;
  return `${mb >= 100 ? mb.toFixed(0) : mb.toFixed(1)} MB`;
}

/** Formats a user-entered number concisely (up to 2 decimal places). */
const plain = (value: number) => String(Number(value.toFixed(2)));
const megabits = (kbps: number) => `${plain(kbps / 1000)} Mbps`;

/** Positive numeric value of an optional field, or null when empty/invalid. */
function positive(input: HTMLInputElement): number | null {
  const value = Number(input.value.trim().replace(',', '.'));
  return Number.isFinite(value) && value > 0 ? value : null;
}

function clock(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function refreshQualityLabels(): void {
  const codec = (codecSelect.value || supportedCodecs[0]?.id || 'h264') as Codec;
  const labels: Record<Quality, string> = {
    high: `High (${megabits(presetBitrate(codec, 'high'))})`,
    balanced: `Balanced (${megabits(presetBitrate(codec, 'balanced'))})`,
    small: `Small (${megabits(presetBitrate(codec, 'small'))})`,
  };
  for (const option of Array.from(qualitySelect.options)) {
    const q = option.value as Quality;
    if (q in labels) option.textContent = labels[q];
  }
}

const codecsReady = probeCodecs().then((found) => {
  supportedCodecs = found;
  probed = true;
  if (!found.length) {
    codecSelect.disabled = true;
    qualitySelect.disabled = true;
    bitrateInput.disabled = true;
    limitInput.disabled = true;
    choose.disabled = true;
    notice.textContent =
      "Your browser doesn't support native WebCodecs video encoding. Try a recent version of Chrome, Edge, Firefox, or Safari, or use the Python CLI below.";
    notice.hidden = false;
  } else {
    codecSelect.replaceChildren(
      ...found.map((c) => {
        const opt = document.createElement('option');
        opt.value = c.id;
        opt.textContent = c.label;
        return opt;
      }),
    );
    refreshQualityLabels();
  }
  next();
  return found;
});

function add(files: Iterable<File>): void {
  for (const file of files) {
    const row = el('li', 'job');
    const head = el('div', 'job-head');
    const name = el('div', 'job-name', file.name);
    name.append(' ', el('span', 'job-size', megabytes(file.size)));
    const actions = el('div', 'job-actions');
    head.append(name, actions);
    const status = el('p', 'job-status', 'Queued');
    const bar = el('progress');
    bar.max = 1;
    bar.value = 0;
    bar.hidden = true;
    const extra = el('div');
    row.append(head, status, bar, extra);
    list.append(row);
    const job: Job = {
      file, state: 'waiting', worker: null, config: null, dirty: false, codecLabel: '', limit: null, run: { kind: 'encode' }, runStarted: 0,
      frames: 0, seconds: 0, describe: '', started: 0,
      url: null, name: '', row, status, bar, actions, extra,
    };
    jobs.push(job);
    renderActions(job);
  }
  results.hidden = jobs.length === 0;
  next();
}

function currentConfig(): EncodeConfig | null {
  const codec = supportedCodecs.find((c) => c.id === codecSelect.value) ?? supportedCodecs[0];
  if (!codec) return null;
  const megabit = positive(bitrateInput);
  const quality = (qualitySelect.value || 'balanced') as Quality;
  const bitrate = megabit !== null ? Math.round(Math.max(0.02, Math.min(200, megabit)) * 1000) : presetBitrate(codec.id, quality);
  const megabyte = positive(limitInput);
  const maxBytes = megabyte === null ? null : Math.round(megabyte * 1e6);
  return { codec: codec.id, bitrate, maxBytes };
}

function settingsChanged(job: Job): boolean {
  if (!job.config || job.state === 'waiting') return false;
  const cur = currentConfig();
  if (!cur) return false;
  return cur.codec !== job.config.codec || cur.bitrate !== job.config.bitrate || cur.maxBytes !== job.config.maxBytes;
}

function makeButton(label: string, action: () => void, extraClass = ''): HTMLButtonElement {
  const node = el('button', extraClass ? `button ${extraClass}` : 'button', label);
  node.type = 'button';
  node.addEventListener('click', action);
  return node;
}

function renderActions(job: Job): void {
  const dirty = settingsChanged(job);
  job.dirty = dirty;
  const nodes: HTMLElement[] = [];

  if (job.state === 'waiting') {
    nodes.push(makeButton('Remove', () => remove(job)));
  } else if (job.state === 'reading' || job.state === 'loading' || job.state === 'converting') {
    if (dirty) nodes.push(makeButton('Cancel & re-encode', () => reencode(job), 'reencode'));
    nodes.push(makeButton('Cancel', () => remove(job)));
  } else if (job.state === 'done') {
    if (job.url) {
      // A link saves the file; dragging it to a folder does the same where the browser supports that (Chromium).
      const save = el('a', 'button primary', 'Save');
      save.href = job.url;
      save.download = job.name;
      save.draggable = true;
      save.title = `Click to save ${job.name}, or drag it straight into a folder`;
      save.addEventListener('dragstart', (event) => {
        event.dataTransfer?.setData('DownloadURL', `video/mp4:${job.name}:${job.url}`);
      });
      nodes.push(save);
    }
    if (dirty) nodes.push(makeButton('Re-encode', () => reencode(job), 'reencode'));
    nodes.push(makeButton('Remove', () => remove(job)));
  } else {
    if (dirty) nodes.push(makeButton('Re-encode', () => reencode(job), 'reencode'));
    nodes.push(makeButton('Remove', () => remove(job)));
  }

  job.actions.replaceChildren(...nodes);
}

function refreshDirtyActions(): void {
  for (const job of jobs) {
    if (settingsChanged(job) !== job.dirty) renderActions(job);
  }
}

function reencode(job: Job): void {
  const wasRunning = running === job;
  job.worker?.terminate();
  job.worker = null;
  if (job.url) {
    URL.revokeObjectURL(job.url);
    job.url = null;
  }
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
  if (wasRunning && probed) {
    running = job;
    start(job);
  } else {
    next();
  }
}

function remove(job: Job): void {
  job.worker?.terminate();
  job.worker = null;
  if (job.url) URL.revokeObjectURL(job.url);
  job.row.remove();
  jobs.splice(jobs.indexOf(job), 1);
  results.hidden = jobs.length === 0;
  if (running === job) running = null;
  refreshSaveAll();
  next();
}

function next(): void {
  if (!probed || running) return;
  const job = jobs.find((j) => j.state === 'waiting');
  if (!job) return;
  running = job;
  start(job);
}

function start(job: Job): void {
  const codec = supportedCodecs.find((c) => c.id === codecSelect.value) ?? supportedCodecs[0];
  if (!codec) {
    fail(job, "Your browser doesn't support native WebCodecs video encoding.", '');
    return;
  }
  const megabit = positive(bitrateInput);
  const quality = (qualitySelect.value || 'balanced') as Quality;
  const bitrate = megabit !== null ? Math.round(Math.max(0.02, Math.min(200, megabit)) * 1000) : presetBitrate(codec.id, quality);
  const megabyte = positive(limitInput);
  job.codecLabel = codec.id === 'h265' ? 'H.265' : codec.label;
  job.limit = megabyte === null ? null : Math.round(megabyte * 1e6);
  job.config = { codec: codec.id, bitrate, maxBytes: job.limit };
  job.state = 'reading';
  job.status.textContent = 'Reading file…';
  job.bar.hidden = false;
  job.bar.removeAttribute('value');
  renderActions(job);

  let worker: Worker;
  try {
    worker = new Worker(new URL('../worker/worker.ts', import.meta.url), { type: 'module' });
  } catch (error) {
    fail(job, `Your browser couldn't start the converter worker (${error instanceof Error ? error.message : String(error)}).`, '');
    return;
  }
  job.worker = worker;
  worker.onmessage = (event: MessageEvent<JobMessage>) => {
    if (job.worker === worker) handle(job, event.data);
  };
  worker.onerror = (event) => {
    if (job.worker === worker) fail(job, `The converter stopped unexpectedly (${event.message || 'unknown error'}).`, '');
  };
  const request: JobRequest = { file: job.file, codec, bitrate, maxBytes: job.limit, core };
  worker.postMessage(request);
}

function handle(job: Job, message: JobMessage): void {
  switch (message.type) {
    case 'reading':
      job.bar.value = message.total ? message.done / message.total : 0;
      break;
    case 'loading':
      job.state = 'loading';
      job.status.textContent = 'Loading deinterlacer…';
      job.bar.removeAttribute('value');
      break;
    case 'plan': {
      job.state = 'converting';
      job.frames = message.frames;
      job.seconds = message.seconds;
      job.started = performance.now();
      job.describe = `${message.width}×${message.height}, ${Number(message.rate.toFixed(2))} fps, ${clock(message.seconds)}`;
      job.status.textContent = 'Converting…';
      job.bar.value = 0;
      const details = el('details');
      details.append(el('summary', '', 'Recording details'), el('pre', '', message.summary));
      job.extra.replaceChildren(details);
      if (message.note) job.extra.prepend(el('p', 'job-note', message.note));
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
      const elapsed = (performance.now() - job.runStarted) / 1000;
      job.bar.value = share;
      let text = `${doing(job)}… ${Math.floor(share * 100)}%`;
      if (elapsed > 1.5 && share > 0.02 && share < 1) {
        text += ` · ${((share * job.seconds) / elapsed).toFixed(1)}× real-time · ~${clock((elapsed * (1 - share)) / share)} left`;
      } else if (share >= 1) {
        text = 'Finalizing MP4…';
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
  if (run.kind === 'encode' || limit === null) return 'Converting';
  if (run.attempt === 1) return `Encoding at ${megabits(run.bitrate)} to fit under ${megabytes(limit)}`;
  return `Still over ${megabytes(limit)} — retrying at ${megabits(run.bitrate)}`;
}

function settle(job: Job): void {
  job.worker?.terminate();
  job.worker = null;
  job.bar.hidden = true;
  if (running === job) running = null;
  next();
}

function finish(job: Job, video: Blob, name: string, bitrate: number | null): void {
  const took = (performance.now() - job.started) / 1000;
  job.state = 'done';
  job.row.classList.add('done');
  job.name = name;
  job.url = URL.createObjectURL(video);
  const fitted = bitrate !== null && job.limit !== null ? ` (${megabits(bitrate)} to fit ${megabytes(job.limit)})` : '';
  job.status.textContent = `${job.describe} · ${job.codecLabel} · ${megabytes(video.size)}${fitted} · done in ${clock(took)}`;

  renderActions(job);
  refreshSaveAll();
  settle(job);
}

function fail(job: Job, message: string, log: string): void {
  job.state = 'failed';
  job.row.classList.add('failed');
  job.status.textContent = `Failed: ${message}`;
  if (log) {
    const details = el('details');
    details.append(el('summary', '', 'FFmpeg log'), el('pre', '', log));
    job.extra.append(details);
  }
  renderActions(job);
  settle(job);
}

function refreshSaveAll(): void {
  saveAll.hidden = jobs.filter((j) => j.state === 'done').length < 2;
}

saveAll.addEventListener('click', () => {
  // Stagger clicks so browsers prompt once for multiple downloads.
  jobs.filter((j) => j.state === 'done').forEach((job, i) => {
    setTimeout(() => job.actions.querySelector<HTMLAnchorElement>('a[download]')?.click(), i * 300);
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

// A custom bitrate overrides the Quality preset.
const onSettingsChange = () => {
  qualitySelect.disabled = !supportedCodecs.length || positive(bitrateInput) !== null;
  refreshDirtyActions();
};
codecSelect.addEventListener('change', () => {
  refreshQualityLabels();
  onSettingsChange();
});
qualitySelect.addEventListener('change', onSettingsChange);
bitrateInput.addEventListener('input', onSettingsChange);
limitInput.addEventListener('input', onSettingsChange);
void codecsReady.then(onSettingsChange);

window.addEventListener('beforeunload', (event) => {
  if (running) event.preventDefault();
});

import { spawn } from 'node:child_process';
import { lstat, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { windowsHeldEnvironment } from './held-recovery-windows.mjs';

const script = fileURLToPath(new URL('./cursor-logger.ps1', import.meta.url));
// Leave room for the application's own 5 s shutdown deadline after killing a stuck child.
const STOP_TIMEOUT_MS = 4500;
const READY_MAX_CHARS = 65_536;
const START_ERROR = 'error: no se pudo iniciar el registrador';
const PIPE_ERROR = 'error: no se pudo comunicar con el registrador';

function localWindowsPath(value) {
  return typeof value === 'string' && /^[a-z]:\\/i.test(value) && !value.includes('/')
    && !/[\p{Cc}<>:"|?*]/u.test(value.slice(3)) && value === win32.normalize(value)
    && (value.length === 3 || !value.endsWith('\\'))
    && value.slice(3).split('\\').every(part => !/[. ]$/.test(part)
      && !/^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])$/i.test(part.split('.')[0].trimEnd()));
}

export const validCursorLoggerFolder = value => value === '' || localWindowsPath(value);

async function checkExecutable(exe) {
  if (process.platform !== 'win32') throw new Error(START_ERROR);
  // Match the held-recovery trust boundary: no PATH lookup or links/junctions on the way to PowerShell.
  let current = win32.parse(exe).root;
  for (const part of exe.slice(current.length).split('\\')) {
    current = win32.join(current, part);
    const info = await lstat(current);
    if (info.isSymbolicLink() || !(current === exe ? info.isFile() : info.isDirectory())) throw new Error(START_ERROR);
  }
  if ((await realpath(exe)).toLowerCase() !== exe.toLowerCase()) throw new Error(START_ERROR);
}

// Injected values/spawner are test inputs, not config. Never copy the server environment wholesale.
export function createCursorLogger({ platform = process.platform, systemRoot = process.env.SystemRoot, tempDir = tmpdir(),
  userProfile = process.env.USERPROFILE, spawn: spawner = spawn, onChange = () => {} } = {}) {
  const available = platform === 'win32';
  let snapshot = { state: available ? 'apagado' : 'no disponible en este sistema' };
  let current = null, closed = false, eligible = false, attempted = false, recording = false, folder = '';

  function publish(state, file) {
    if (state === snapshot.state && file === snapshot.file) return;
    snapshot = file ? { state, file } : { state };
    try { onChange(); } catch { /* Status delivery must not prevent collection or cleanup. */ }
  }

  function complete(run, state) {
    if (current !== run) return;
    clearTimeout(run.timer);
    current = null;
    publish(state, run.file);
    run.resolve();
    maybeStart();
  }

  function completeExit(run, code) {
    complete(run, run.error || (run.stopping && code === 0 ? 'detenido' : 'error: el registrador terminó antes de tiempo'));
  }

  function stop(run = current) {
    if (!run) return Promise.resolve();
    if (run.stopping) return run.done;
    run.stopping = true;
    if (!run.child) {
      // Cancel a launch still checking the executable. It cannot spawn after this.
      complete(run, run.error || 'detenido');
    } else {
      run.timer = setTimeout(() => {
        if (run.exitCode !== undefined) { completeExit(run, run.exitCode); return; }
        run.error ||= 'error: el registrador no se detuvo a tiempo';
        publish(run.error, run.file);
        try { run.child.kill(); } catch { /* Keep the reservation until exit, even if kill fails. */ }
        run.resolve();
      }, STOP_TIMEOUT_MS);
      if (run.exitCode === undefined) {
        try { run.child.stdin.end('fin\n'); }
        catch { run.error ||= PIPE_ERROR; publish(run.error, run.file); }
      }
    }
    return run.done;
  }

  function fail(run, state) {
    if (current !== run || run.error) return;
    run.error = state;
    publish(state, run.file);
    stop(run);
  }

  function mark(run) {
    if (!run.file || run.stopping || run.exitCode !== undefined || run.marked || !(recording || run.pendingMark)) return;
    run.marked = true;
    try {
      run.child.stdin.write('marca\n');
      if (!run.error) publish('marca puesta', run.file);
    } catch { fail(run, PIPE_ERROR); }
  }

  async function launch(run, output) {
    try {
      if (!validCursorLoggerFolder(output)) throw new Error(START_ERROR);
      const env = { ...windowsHeldEnvironment({ systemRoot, tempDir }) };
      if (output === '') {
        if (!localWindowsPath(userProfile)) throw new Error(START_ERROR);
        env.USERPROFILE = userProfile;
      }
      const exe = win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      if (spawner === spawn) await checkExecutable(exe);
      if (current !== run) return;
      // Reserve redirected stdin for the script's control reader, not PowerShell's pipeline.
      const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-InputFormat', 'None',
        '-File', script, '-Control'];
      if (output !== '') args.push('-Carpeta', output);
      const child = run.child = spawner(exe, args, { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env });
      // 'exit' can precede the final stdout data. Keep reading the ready line until 'close'.
      child.once('exit', code => { run.exitCode = code; });
      child.once('close', code => completeExit(run, code));
      child.on('error', () => {
        if (!child.pid) complete(run, run.error || START_ERROR);
        else if (!run.stopping) fail(run, PIPE_ERROR);
      });
      for (const stream of [child.stdin, child.stdout]) {
        stream.on('error', () => { if (!run.stopping) fail(run, PIPE_ERROR); });
      }
      // Drain diagnostics without copying raw PowerShell errors (and local paths) to status.
      child.stderr.on('error', () => {});
      child.stderr.resume();

      let pending = '';
      child.stdout.setEncoding('utf8').on('data', chunk => {
        if (current !== run || run.file || run.error) return;
        pending += chunk;
        const end = pending.indexOf('\n');
        if (end < 0 && pending.length <= READY_MAX_CHARS) return;
        let ready;
        if (end >= 0 && end <= READY_MAX_CHARS) {
          try { ready = JSON.parse(pending.slice(0, end)); } catch { /* Invalid handshake. */ }
        }
        pending = '';
        if (ready?.ready !== true || !localWindowsPath(ready.file)) {
          fail(run, 'error: respuesta no válida del registrador');
          return;
        }
        run.file = ready.file;
        if (run.exitCode === undefined) {
          publish(run.stopping ? 'deteniendo' : 'grabando', run.file);
          mark(run);
        }
      });
    } catch { complete(run, START_ERROR); }
  }

  function maybeStart() {
    if (closed || !eligible || attempted || current) return;
    attempted = true;
    // Reserve synchronously so repeated status updates can't start a second child.
    const run = { stopping: false, marked: false, pendingMark: false };
    run.done = new Promise(resolve => { run.resolve = resolve; });
    current = run;
    publish('iniciando');
    void launch(run, folder);
  }

  return {
    status: () => ({ ...snapshot }),
    observe(status, settings) {
      if (!available || closed) return;
      const isRecording = status.recording === true && status.recordingKnown !== false;
      const edge = isRecording && !recording;
      recording = isRecording;
      const wanted = settings?.enabled === true && status.streaming === true;
      eligible = wanted && status.streamingKnown !== false;
      folder = settings?.folder === undefined ? '' : settings.folder;
      if (!wanted) {
        attempted = false;
        stop();
        return;
      }
      maybeStart();
      if (edge && current && !current.stopping) {
        current.pendingMark = true;
        mark(current);
      }
    },
    close() {
      closed = true;
      return stop();
    },
  };
}

/* NEXA Video Studio (browser side). Editing itself happens in the video worker. */
(() => {
  const SETTINGS = 'nexa_video_worker';
  const PROJECT = 'nexa_video_project';
  const $ = (id) => document.getElementById(id);
  const root = $('videoStudio');
  if (!root) return;

  const read = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key)) || fallback; } catch { return fallback; } };
  const write = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode */ } };

  const settings = read(SETTINGS, { url: 'http://localhost:4000', code: '' });
  let project = read(PROJECT, null); // { videoId, name, duration, versions: [...], index }
  let busy = false;
  let epoch = 0;
  let localUrl = '';

  const base = () => settings.url.trim().replace(/\/+$/, '');
  const fileUrl = (path, extra = '') => `${base()}${path}?token=${encodeURIComponent(settings.code)}${extra}`;
  const current = () => project?.versions[project.index] || null;

  async function worker(path, options = {}) {
    let res;
    try {
      res = await fetch(base() + path, { ...options, headers: { Authorization: `Bearer ${settings.code}`, ...options.headers } });
    } catch {
      throw new Error('Cannot reach the video worker. Check that it is running and the address below is right.');
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Worker error (${res.status}).`);
    return data;
  }

  function say(text, who = 'bot') {
    const el = document.createElement('div');
    el.className = `vs-msg ${who}`;
    el.textContent = text;
    $('vsLog').appendChild(el);
    $('vsLog').scrollTop = $('vsLog').scrollHeight;
  }

  function progress(stage, percent) {
    $('vsProgress').hidden = stage === null;
    if (stage === null) return;
    $('vsStage').textContent = `${stage}… ${percent}%`;
    $('vsBar').value = percent;
  }

  function setBusy(value) {
    busy = value;
    ['vsEdit', 'vsFile', 'vsMusic', 'vsTrim', 'vsNew'].forEach((id) => { $(id).disabled = value; });
    refresh();
  }

  function drawTimeline() {
    const track = $('vsTimeline');
    track.replaceChildren();
    const version = current();
    const total = project?.duration || 0;
    if (!total) return;
    const parts = version?.segments || [{ start: 0, end: total, speed: 1 }];
    for (const part of parts) {
      const block = document.createElement('button');
      block.type = 'button';
      block.className = `vs-part${part.speed < 1 ? ' slow' : part.speed > 1 ? ' fast' : ''}`;
      block.style.left = `${(part.start / total) * 100}%`;
      block.style.width = `${Math.max(0.5, ((part.end - part.start) / total) * 100)}%`;
      block.title = `${part.start.toFixed(1)}s to ${part.end.toFixed(1)}s at ${part.speed.toFixed(2)}x`;
      block.addEventListener('click', () => { $('vsSource').currentTime = part.start; });
      track.appendChild(block);
    }
    $('vsDuration').textContent = `Original ${total.toFixed(1)}s${version ? ` → edit ${version.duration.toFixed(1)}s` : ''}`;
  }

  function refresh() {
    const version = current();
    $('vsDrop').hidden = Boolean(project);
    $('vsWork').hidden = !project;
    $('vsResult').hidden = !version;
    $('vsUndo').disabled = busy || !project || project.index < 0;
    $('vsRedo').disabled = busy || !project || project.index >= project.versions.length - 1;
    if (!project) return;
    const source = localUrl || fileUrl(`/videos/${project.videoId}/file`);
    if ($('vsSource').dataset.src !== source) { $('vsSource').dataset.src = source; $('vsSource').src = source; }
    if (version) {
      const url = fileUrl(`/jobs/${version.jobId}/file`);
      if ($('vsOutput').dataset.src !== url) { $('vsOutput').dataset.src = url; $('vsOutput').src = url; }
      $('vsDownload').href = fileUrl(`/jobs/${version.jobId}/file`, '&download=1');
    }
    const history = $('vsHistory');
    history.replaceChildren();
    project.versions.forEach((v, i) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = i === project.index ? 'active' : '';
      item.textContent = `${i + 1}. ${v.instruction}`;
      item.disabled = busy;
      item.addEventListener('click', () => go(i));
      history.appendChild(item);
    });
    drawTimeline();
  }

  function go(index) {
    project.index = index;
    write(PROJECT, project);
    refresh();
  }

  async function upload(file) {
    if (!file || busy) return;
    if (!/\.(mp4|mov|webm|m4v)$/i.test(file.name)) { say('Choose an MP4, MOV or WebM video.'); return; }
    const run = ++epoch;
    setBusy(true);
    progress('Uploading', 0);
    try {
      // XMLHttpRequest is used because it reports upload progress.
      const meta = await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', `${base()}/videos`);
        xhr.setRequestHeader('Authorization', `Bearer ${settings.code}`);
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
        xhr.upload.onprogress = (e) => e.lengthComputable && progress('Uploading', Math.round((e.loaded / e.total) * 100));
        xhr.onload = () => {
          let data = {};
          try { data = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
          if (xhr.status === 201) resolve(data); else reject(new Error(data.error || 'Upload failed.'));
        };
        xhr.onerror = () => reject(new Error('Cannot reach the video worker. Check that it is running, then check the address and access code.'));
        xhr.send(file);
      });
      if (run !== epoch) return;
      if (localUrl) URL.revokeObjectURL(localUrl);
      localUrl = URL.createObjectURL(file);
      project = { videoId: meta.id, name: file.name, duration: meta.duration, versions: [], index: -1 };
      write(PROJECT, project);
      $('vsStart').value = 0;
      $('vsEnd').value = meta.duration.toFixed(1);
      say(`Uploaded ${file.name} (${meta.duration.toFixed(1)}s). Tell me how to edit it.`);
    } catch (error) {
      say(error.message);
    } finally {
      if (run === epoch) { progress(null); setBusy(false); }
    }
  }

  async function render(plan, instruction, reply) {
    const run = epoch;
    const { jobId } = await worker(`/videos/${project.videoId}/render`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ plan }),
    });
    for (;;) {
      await new Promise((r) => setTimeout(r, 900));
      const job = await worker(`/jobs/${jobId}`);
      if (run !== epoch) return;
      if (job.status === 'error') throw new Error(job.error);
      progress(job.stage, job.progress);
      if (job.status !== 'done') continue;
      project.versions = project.versions.slice(0, project.index + 1);
      project.versions.push({ jobId, plan: job.plan, instruction, segments: job.segments, duration: job.duration });
      project.index = project.versions.length - 1;
      write(PROJECT, project);
      say([reply || 'Your edit is ready.', ...job.notes].join(' '));
      return;
    }
  }

  async function withJob(task) {
    const run = epoch;
    setBusy(true);
    try {
      await task();
    } catch (error) {
      if (run === epoch) say(error.message);
    } finally {
      if (run === epoch) { progress(null); setBusy(false); }
    }
  }

  function aiEdit() {
    const instruction = $('vsPrompt').value.trim();
    const mode = $('vsMode').value;
    if (busy || !project || (!instruction && !mode)) { if (project && !busy) say('Type what to change, or choose a mode.'); return; }
    const label = instruction || `${$('vsMode').selectedOptions[0].textContent} mode`;
    say(label, 'user');
    withJob(async () => {
      progress('NEXA is planning the edit', 0);
      const res = await fetch('/api/video/plan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instruction, mode, duration: project.duration, plan: current()?.plan || null }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'NEXA could not plan the edit.');
      await render(data.plan, label, data.reply);
      $('vsPrompt').value = '';
      $('vsMode').value = '';
    });
  }

  function trim() {
    const start = Number($('vsStart').value);
    const end = Number($('vsEnd').value);
    if (!(end > start)) { say('The end time must be after the start time.'); return; }
    const label = `Trim ${start}s to ${end}s`;
    say(label, 'user');
    withJob(() => render({ ...current()?.plan, trimStart: start, trimEnd: end }, label, 'Trimmed.'));
  }

  async function addMusic(file) {
    if (!file || !project) return;
    withJob(async () => {
      progress('Uploading music', 0);
      await worker(`/videos/${project.videoId}/music`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file });
      say(`Music added: ${file.name}`);
      await render({ ...current()?.plan, music: { enabled: true, volume: 0.25 } }, 'Add background music', 'Background music added.');
    });
  }

  async function check() {
    $('vsState').textContent = 'Checking…';
    try {
      const health = await worker('/health');
      await worker('/jobs/000000000000000000000000').catch((e) => { if (/access code/i.test(e.message)) throw e; });
      $('vsState').textContent = !health.ffmpeg ? 'Worker found, but FFmpeg is missing' : `Connected${health.subtitles ? '' : ' (subtitles off)'}`;
    } catch (error) {
      $('vsState').textContent = error.message;
    }
  }

  function open() {
    root.hidden = false;
    $('chatDrawer').hidden = true;
    document.querySelector('.chat-container').inert = true;
    refresh();
    check();
    $('vsClose').focus();
  }
  function close() {
    root.hidden = true;
    document.querySelector('.chat-container').inert = false;
    root.querySelectorAll('video').forEach((v) => v.pause());
  }

  $('videoStudioButton').addEventListener('click', open);
  $('vsClose').addEventListener('click', close);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !root.hidden) close(); });
  $('vsUrl').value = settings.url;
  $('vsCode').value = settings.code;
  $('vsConnect').addEventListener('click', () => {
    settings.url = $('vsUrl').value;
    settings.code = $('vsCode').value.trim();
    write(SETTINGS, settings);
    check();
    refresh();
  });
  $('vsFile').addEventListener('change', (e) => { upload(e.target.files[0]); e.target.value = ''; });
  $('vsMusic').addEventListener('change', (e) => { addMusic(e.target.files[0]); e.target.value = ''; });
  $('vsDrop').addEventListener('click', () => $('vsFile').click());
  ['dragover', 'drop'].forEach((type) => root.addEventListener(type, (e) => {
    e.preventDefault();
    if (type === 'drop') upload(e.dataTransfer.files[0]);
  }));
  $('vsEdit').addEventListener('click', aiEdit);
  $('vsTrim').addEventListener('click', trim);
  $('vsUndo').addEventListener('click', () => go(project.index - 1));
  $('vsRedo').addEventListener('click', () => go(project.index + 1));
  $('vsNew').addEventListener('click', () => {
    epoch += 1;
    if (localUrl) URL.revokeObjectURL(localUrl);
    localUrl = '';
    project = null;
    write(PROJECT, null);
    ['vsSource', 'vsOutput'].forEach((id) => { $(id).removeAttribute('src'); delete $(id).dataset.src; $(id).load(); });
    $('vsLog').replaceChildren();
    refresh();
  });
})();

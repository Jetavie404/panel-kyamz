(() => {
  'use strict';
  const $w = (s) => document.querySelector(s);
  const marker = '[[KYAMZ_WORKER:HUTAOBOT]]';
  const workerPage = $w('#workersPage');
  if (!workerPage) return;
  function isWorker(s) { return String(s.note || '').includes(marker); }
  function setPage() {
    document.querySelectorAll('.page').forEach(p => p.classList.toggle('hidden', p.id !== 'workersPage'));
    document.querySelectorAll('.nav').forEach(b => b.classList.toggle('active', b.dataset.page === 'workers'));
    const crumb = $w('#crumbTitle'); if (crumb) crumb.textContent = 'Worker HutaoBot';
    document.querySelector('.sidebar')?.classList.remove('open');
    $w('#sidebarBackdrop')?.classList.remove('visible');
  }
  document.querySelector('.nav[data-page="workers"]')?.addEventListener('click', e => {
    e.preventDefault(); e.stopImmediatePropagation(); setPage(); refresh();
  }, true);
  async function refresh() {
    try {
      const data = await api('/overview');
      const workers = (data.servers || []).filter(isWorker);
      $w('#workerTotal').textContent = workers.length;
      $w('#workerOnline').textContent = workers.filter(x => x.status === 'running').length;
      $w('#workerOffline').textContent = workers.filter(x => x.status !== 'running').length;
      $w('#workerList').innerHTML = workers.map(s => {
        const running = s.status === 'running';
        return '<article class="server-card"><div class="server-card-top"><span class="server-kind">HUTAOBOT · NODE WORKER</span><span class="status '+(running?'running':'stopped')+'">'+(running?'Running':'Stopped')+'</span></div><h3>'+esc(s.name)+'</h3><div class="startup-code">'+esc(s.startup)+'</div><div class="server-card-foot"><span>RAM label '+Number(s.memoryMB||0)+' MB · PID '+(s.pid||'—')+'</span><div class="worker-card-actions"><button class="btn ghost" data-worker-open="'+esc(s.id)+'">Kelola</button><button class="btn orange" data-worker-install="'+esc(s.id)+'">Pasang/Perbaiki</button><button class="btn green" data-worker-start="'+esc(s.id)+'" '+(running?'disabled':'')+'>Start</button><button class="btn dark" data-worker-stop="'+esc(s.id)+'" '+(!running?'disabled':'')+'>Stop</button><button class="btn orange" data-worker-restart="'+esc(s.id)+'">Restart</button></div></div></article>';
      }).join('') || '<div class="notice worker-empty">Belum ada worker. Tekan “Tambah Worker” untuk membuat proses khusus HutaoBot.</div>';
      workerPage.querySelectorAll('[data-worker-open]').forEach(b => b.onclick = () => openServer(b.dataset.workerOpen));
      workerPage.querySelectorAll('[data-worker-install]').forEach(b => b.onclick = () => install(b.dataset.workerInstall));
      workerPage.querySelectorAll('[data-worker-start]').forEach(b => b.onclick = () => act(b.dataset.workerStart,'start'));
      workerPage.querySelectorAll('[data-worker-stop]').forEach(b => b.onclick = () => act(b.dataset.workerStop,'stop'));
      workerPage.querySelectorAll('[data-worker-restart]').forEach(b => b.onclick = () => act(b.dataset.workerRestart,'restart'));
    } catch (e) { toast(e.message, true); }
  }
  async function install(id) {
    try {
      await api('/servers/'+encodeURIComponent(id)+'/stop',{method:'POST'});
      await api('/servers/'+encodeURIComponent(id)+'/install-worker',{method:'POST'});
      toast('Runtime HutaoBot terpasang. Tekan Start; dependency FFmpeg dipasang otomatis saat pertama berjalan.');
      await refresh(); openServer(id);
    } catch(e) { toast(e.message,true); }
  }
  async function act(id, action) {
    try { await api('/servers/'+encodeURIComponent(id)+'/'+action,{method:'POST'}); toast('Perintah '+action+' worker dikirim'); await refresh(); }
    catch(e) { toast(e.message,true); }
  }
  $w('#createWorkerBtn').onclick = () => $w('#workerCreateForm').classList.toggle('hidden');
  $w('#cancelWorkerCreate').onclick = () => $w('#workerCreateForm').classList.add('hidden');
  $w('#refreshWorkers').onclick = refresh;
  $w('#workerCreateForm').onsubmit = async e => {
    e.preventDefault();
    const note = marker+' '+$w('#workerNote').value.trim();
    const body = {name:$w('#workerName').value.trim(),runtime:'node',startup:$w('#workerStartup').value.trim()||'node index.js',note,memoryMB:Number($w('#workerMemory').value),cpuPercent:Number($w('#workerCpu').value),autoRestart:$w('#workerAutoRestart').checked};
    try {
      const result = await api('/servers',{method:'POST',body:JSON.stringify(body)});
      $w('#workerCreateForm').classList.add('hidden'); toast('Worker HutaoBot berhasil dibuat dengan runtime FFmpeg.');
      await loadOverview(); await refresh(); openServer(result.server.id);
    } catch(err) { toast(err.message,true); }
  };
  window.addEventListener('focus', () => { if (!$w('#workersPage').classList.contains('hidden')) refresh(); });
  setInterval(() => { if (!$w('#workersPage').classList.contains('hidden')) refresh(); }, 7000);
})();
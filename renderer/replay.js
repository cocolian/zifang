'use strict';

(() => {
  const api = window.zifang;
  const names = { chatgpt: 'ChatGPT', codex: 'Codex', text: '文本用例' };
  let indexState = { entries: [], total: 0, imported: 0, skipped: 0, offset: 0, pageSize: 100 };
  let selection;
  let sample;
  let working = false;
  let loading = false;
  let stopped = false;
  let revision = 0;
  let batchPlan = { eligible: 0 };
  let batchFile = '';

  function controls() {
    const locked = working || loading;
    $('replayImport').disabled = locked || !api;
    $('replaySearch').disabled = locked || !indexState.imported;
    $('replayPrevious').disabled = locked || indexState.offset === 0;
    $('replayNext').disabled = locked || indexState.offset + indexState.pageSize >= indexState.total;
    $('replayBatch').disabled = locked || !batchPlan.eligible;
    $('replayReveal').classList.toggle('hidden', !batchFile);
    $('replayRound').disabled = locked;
    $('replayThreads').inert = locked;
    $('replayStart').disabled = locked || !sample || !!sample.issue;
    $('replayOffice').disabled = locked || !sample || !!sample.officeIssue;
    $('replayResearch').disabled = locked || !sample || !!sample.issue;
    $('replayExport').disabled = locked || !sample?.runs.length;
    $('replayStop').classList.toggle('hidden', !working);
    $('replayStop').disabled = stopped;
  }

  async function refreshPlan() {
    batchPlan = await api.replayBatchPlan();
    $('replayBatchCount').textContent = batchPlan.rounds ? batchPlan.eligible + ' 轮可回放 · ' + batchPlan.blocked +
      ' 轮待补上下文' + (batchPlan.redaction ? ' · ' + batchPlan.redaction + ' 轮待脱敏' : '') : '';
    controls();
  }

  function renderIndex() {
    const { entries, total, imported, skipped, offset } = indexState;
    const count = imported ? '共 ' + imported + ' 个会话 · 匹配 ' + total + ' 个' : '';
    $('replayCount').textContent = count + (skipped ? ' · 跳过 ' + skipped + ' 个无有效结构的条目' : '');
    const list = $('replayThreads');
    list.replaceChildren();
    if (imported && !entries.length) list.append(el('p', 'empty', '没有匹配的会话'));
    for (const entry of entries) {
      const button = el('button', 'search-row replay-thread');
      button.type = 'button';
      button.classList.toggle('current', entry.id === selection?.threadId);
      if (entry.id === selection?.threadId) button.setAttribute('aria-current', 'true');
      const content = el('span', 'search-text');
      content.append(el('strong', '', entry.title), el('small', '', names[entry.source] + ' · ' + entry.rounds + ' 轮'));
      button.append(content);
      button.onclick = () => execute(() => selectThread(entry.id));
      list.append(button);
    }
    $('replayPrevious').classList.toggle('hidden', !offset);
    $('replayNext').classList.toggle('hidden', offset + indexState.pageSize >= total);
    controls();
  }

  function renderAnswer() {
    const selected = Number($('replayRunHistory').value);
    const run = sample?.runs[selected];
    const answer = $('replayAnswer');
    answer.replaceChildren();
    if (run?.evidence || run?.mode === 'research') {
      const rendered = el('div', 'reply-body replay-research');
      const open = value => execute(() => api.openLink({ value }));
      appendMarkdown(rendered, run.answer, open);
      appendResearchSources(rendered, run.evidence, open);
      answer.append(rendered);
    } else {
      answer.append(el('pre', '', run?.answer || '回放完成后显示新答复。'));
    }
    const files = run?.artifacts;
    $('replayOfficeFiles').textContent = files?.length ? '成品文件 ' + files.join('、') : '';
    $('replayOfficeFiles').classList.toggle('hidden', !files?.length);
    $('replayOfficeReveal').classList.toggle('hidden', !sample?.revealableRuns?.[selected]);
  }

  function showSample(next, resetNotes) {
    sample = next;
    $('replayEmpty').classList.toggle('hidden', !!sample);
    $('replayDetail').classList.toggle('hidden', !sample);
    if (!sample) {
      controls();
      return;
    }
    $('replayReferenceTitle').textContent = names[sample.source.product] + ' 原答复';
    $('replayReference').textContent = sample.reference || '原会话没有可见的文字答复。';
    $('replayIssue').textContent = sample.issue;
    $('replayIssue').classList.toggle('hidden', !sample.issue);
    const context = sample.issue ? sample.officeInput : sample.input;
    $('replayContextLabel').textContent = context.length ?
      (sample.issue ? '办公回放文字上下文' : '回放上下文') + '（' + context.length + ' 条）' : '原始提问';
    $('replayInput').textContent = context.length ? context.map(message =>
      (message.role === 'user' ? '用户' : '原会话助手') + '\n' + message.text).join('\n\n') : sample.question;
    if (resetNotes) {
      $('replayContext').open = false;
      $('replayNotes').value = sample.notes;
    }
    const runs = $('replayRunHistory');
    runs.replaceChildren();
    for (const [number, run] of sample.runs.entries()) {
      const date = new Date(run.completedAt);
      const timestamp = isNaN(date) ? '' : date.toLocaleString();
      const option = el('option', '', [{ task: '携带材料回放', research: '联网复核' }[run.mode] || '文本回放',
        '子房 ' + run.appVersion, run.model, timestamp].filter(Boolean).join(' · '));
      option.value = number;
      runs.append(option);
    }
    runs.classList.toggle('hidden', !sample.runs.length);
    if (sample.runs.length) runs.value = String(sample.runs.length - 1);
    renderAnswer();
    controls();
  }

  function setStatus(message) {
    $('replayStatus').textContent = message;
  }

  async function execute(operation) {
    setError('replayError');
    try {
      await operation();
    } catch (error) {
      setError('replayError', error);
    }
  }

  async function refreshIndex(offset = 0) {
    const request = ++revision;
    const next = await api.replayIndex({ query: $('replaySearch').value, offset });
    if (revision !== request || loading || working) return;
    indexState = next;
    renderIndex();
  }

  async function withLoading(operation) {
    if (working || loading) return;
    loading = true;
    controls();
    try {
      await operation();
    } finally {
      loading = false;
      controls();
    }
  }

  async function selectThread(threadId) {
    await withLoading(async () => {
      const detail = await api.replayThread({ threadId });
      const first = detail.rounds.findLast(round => round.hasRuns) ||
        detail.rounds.find(round => !round.issue) || detail.rounds[0];
      const destination = { threadId, round: first.round };
      const view = await api.replayPreview(destination);
      selection = destination;
      const picker = $('replayRound');
      picker.replaceChildren();
      for (const round of detail.rounds) {
        const option = el('option', '', '第 ' + (round.round + 1) + ' 轮' +
          (round.issue ? ' · 待补上下文' : '') + (round.summary ? ' · ' + round.summary : ''));
        option.value = round.round;
        picker.append(option);
      }
      picker.value = String(selection.round);
      setStatus('');
      showSample(view, true);
      renderIndex();
    });
  }

  $('replayButton').onclick = () => {
    showDialog('replayDialog');
    if (!api) $('replayEmpty').textContent = '请在子房桌面客户端导入会话。';
    controls();
    if (api && !indexState.imported) execute(async () => {
      await refreshIndex();
      await refreshPlan();
      if (indexState.startupError) setError('replayError', indexState.startupError);
    });
  };
  $('replayImport').onclick = () => execute(() => withLoading(async () => {
    revision++;
    const result = await api.importReplay();
    if (!result) return;
    indexState = result;
    selection = undefined;
    $('replaySearch').value = '';
    showSample(undefined, true);
    renderIndex();
    await refreshPlan();
    setStatus('会话已导入');
  }));
  $('replaySearch').oninput = () => execute(() => refreshIndex());
  $('replayPrevious').onclick = () => execute(() => refreshIndex(Math.max(0, indexState.offset - indexState.pageSize)));
  $('replayNext').onclick = () => execute(() => refreshIndex(indexState.offset + indexState.pageSize));
  $('replayRound').onchange = () => execute(() => withLoading(async () => {
    const previous = selection.round;
    const pick = { ...selection, round: Number($('replayRound').value) };
    try {
      const next = await api.replayPreview(pick);
      selection = pick;
      setStatus('');
      showSample(next, true);
    } catch (error) {
      $('replayRound').value = String(previous);
      throw error;
    }
  }));
  $('replayRunHistory').onchange = renderAnswer;
  $('replayOfficeReveal').onclick = () => execute(() => api.revealOfficeReplay({
    ...selection, run: Number($('replayRunHistory').value),
  }));
  async function runRound(method) {
    if (working || loading || !sample || (method === 'startOfficeReplay' ? sample.officeIssue : sample.issue)) return;
    stopped = false;
    working = true;
    controls();
    setStatus(method === 'startResearchReplay' ? '等待确认或读取原文…' : '等待确认或模型回复…');
    try {
      const result = await api[method](selection);
      if (result) showSample(result, false);
      setStatus(result ? '回放完成' : '已取消');
    } catch (error) {
      if (!stopped) {
        setStatus('');
        throw error;
      }
      setStatus('已停止');
    } finally {
      working = false;
      stopped = false;
      controls();
    }
  }
  $('replayStart').onclick = () => execute(() => runRound('startReplay'));
  $('replayOffice').onclick = () => execute(() => runRound('startOfficeReplay'));
  $('replayResearch').onclick = () => execute(() => runRound('startResearchReplay'));
  function showBatch(value) {
    const phase = { running: '批量回放', finished: '批量回放完成', stopped: '批量回放已停止', blocked: '批量回放暂停' };
    batchFile = value.file;
    setStatus(phase[value.phase] + ' · 已完成 ' + value.completed + ' / ' + value.total +
      (value.failed ? ' · 失败 ' + value.failed : '') + (value.reason ? ' · ' + value.reason : ''));
    controls();
  }

  api?.onEvent(event => { if (event.type === 'replay-batch') showBatch(event.status); });
  $('replayReveal').onclick = () => execute(() => api.revealReplayBatch());
  $('replayBatch').onclick = () => execute(async () => {
    if (working || loading || !batchPlan.eligible) return;
    stopped = false;
    working = true;
    controls();
    setStatus('等待确认批量范围…');
    try {
      const result = await api.startReplayBatch();
      if (result) showBatch(result);
      else setStatus('已取消');
    } finally {
      working = false;
      stopped = false;
      controls();
    }
  });
  $('replayStop').onclick = () => execute(async () => {
    stopped = true;
    controls();
    await api.stopReplay();
  });
  $('replayExport').onclick = () => execute(() => withLoading(async () => {
    if (await api.saveReplay({ ...selection, notes: $('replayNotes').value })) setStatus('对照报告已保存');
  }));
  controls();
})();

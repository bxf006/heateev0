/** 页面交互、参数校验与 IndexedDB 历史。业务公式统一位于 calculations.js。 */
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const L = window.CompressorLogic;
  const clone = value => JSON.parse(JSON.stringify(value));
  const MODE_NAMES = { heating: '制热', cooling: '制冷', dhw: '热水' };
  const FUNCTION_NAMES = { boost: 'Boost / 强力', normal: 'Normal / 常规', eco: 'ECO / 经济', quiet: 'Quiet / 静音' };
  // functionModes 为多选集合；functionMode 仅指定上方卡片当前查看的模式。
  const state = { mode: 'heating', functionMode: 'normal', functionModes: ['normal'], quietLevel: -1, ta: 7, tw: 35 };
  const modesOf = value => value.functionModes || [value.functionMode];
  const selectedModes = () => L.FUNCTIONS.filter(mode => state.functionModes.includes(mode));
  const perModeState = functionMode => ({ ...state, functionMode, quietLevel: functionMode === 'quiet' ? state.quietLevel : -1 });
  let config, sourceConfig, fileConfigs, quietLimits, selectedSource, surface;
  let parameterGroup = 'heating', parameterTimer, meshDirty = true;
  let database = null, records = [], saving = false, toastTimer;
  const parameterInputs = new Map();

  function notify(message) {
    $('toast').textContent = message;
    $('toast').hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { $('toast').hidden = true; }, 3500);
  }

  function showFatal(message) {
    $('fatal-error').hidden = false;
    $('fatal-error').textContent = message;
    $('save-record').disabled = true;
  }

  function createParameterInputs() {
    for (const meta of L.PARAMETERS) {
      const field = document.createElement('div');
      field.className = 'parameter-field';
      field.dataset.group = meta.group;
      const label = document.createElement('label');
      label.htmlFor = `input-${meta.id}`;
      const code = document.createElement('strong'); code.textContent = meta.id;
      const description = document.createElement('span'); description.textContent = meta.label;
      label.append(code, description);
      const wrapper = document.createElement('div'); wrapper.className = 'parameter-input';
      const input = document.createElement('input');
      Object.assign(input, { type: 'number', id: `input-${meta.id}`, step: 'any', inputMode: 'decimal' });
      input.setAttribute('aria-label', `${meta.id} ${meta.label}，单位${meta.unit}`);
      if (meta.unit !== '℃') input.min = '0';
      if (meta.unit === '%') input.max = '100';
      const unit = document.createElement('span'); unit.textContent = meta.unit;
      wrapper.append(input, unit); field.append(label, wrapper);
      $('parameter-grid').append(field);
      parameterInputs.set(meta.id, input);
      input.addEventListener('input', () => {
        clearTimeout(parameterTimer);
        parameterTimer = setTimeout(() => update(true), 120);
      });
      input.addEventListener('change', () => { clearTimeout(parameterTimer); update(true); });
    }
    switchParameterGroup('heating');
  }

  function switchParameterGroup(group) {
    parameterGroup = group;
    for (const element of $('parameter-grid').children) element.hidden = element.dataset.group !== group;
    for (const tab of document.querySelectorAll('[data-group][role=tab]')) {
      const active = tab.dataset.group === group;
      tab.classList.toggle('selected', active);
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
    }
    $('parameter-grid').setAttribute('aria-labelledby', `tab-${group}`);
  }

  function fillParameters() {
    for (const { id } of L.PARAMETERS) parameterInputs.get(id).value = config.parameters[id];
  }

  function readParameters() {
    const parameters = {};
    for (const [id, input] of parameterInputs) parameters[id] = input.value.trim() === '' ? NaN : Number(input.value);
    return parameters;
  }

  function refreshConfigSelect() {
    const select = $('config-select');
    select.replaceChildren();
    const addOption = (parent, value, text) => {
      const option = document.createElement('option'); option.value = value; option.textContent = text; parent.append(option);
    };
    const group = document.createElement('optgroup'); group.label = '配置文件';
    for (const item of fileConfigs) addOption(group, `file:${item.id}`, `${item.name} · ${item.heatingCapacityKw} kW`);
    select.append(group);
    if (records.length) {
      const saved = document.createElement('optgroup'); saved.label = '已保存的配置';
      for (const record of records) addOption(saved, `history:${record.id}`, `${record.name} · ${record.config.heatingCapacityKw} kW`);
      select.append(saved);
    }
    if (![...select.options].some(option => option.value === selectedSource)) {
      selectedSource = 'custom';
      addOption(select, 'custom', '当前自定义配置');
    }
    select.value = selectedSource;
  }

  function refreshModeButtons() {
    for (const button of document.querySelectorAll('[data-mode]')) {
      const active = button.dataset.mode === state.mode;
      button.classList.toggle('selected', active); button.setAttribute('aria-pressed', String(active));
    }
    for (const button of document.querySelectorAll('[data-function]')) {
      const active = state.functionModes.includes(button.dataset.function);
      button.classList.toggle('selected', active); button.setAttribute('aria-pressed', String(active));
      button.style.setProperty('--mode-color', window.FrequencySurface.palette[button.dataset.function].upper);
    }
    const quiet = $('quiet-level'); quiet.replaceChildren();
    if (state.functionModes.includes('quiet')) {
      if (![0, 1, 2].includes(state.quietLevel)) state.quietLevel = 0;
      for (const [value, text] of [[0, '0：轻度静音'], [1, '1：中度静音'], [2, '2：深度静音']]) {
        const option = document.createElement('option'); option.value = value; option.textContent = text; quiet.append(option);
      }
      quiet.disabled = false; quiet.value = String(state.quietLevel);
    } else {
      state.quietLevel = -1;
      const option = document.createElement('option'); option.value = '-1'; option.textContent = '−1：关闭'; quiet.append(option);
      quiet.disabled = true;
    }
    renderModeLegend();
  }

  function restoreRecord(record) {
    loadConfig(record.config, `history:${record.id}`, record.state);
    notify(`已恢复“${record.name}”的参数和工况`);
  }

  function loadConfig(next, source, savedState) {
    clearTimeout(parameterTimer);
    sourceConfig = clone(next);
    // 兼容旧历史：忽略其中内嵌的静音表，始终使用 config.js 的公用表。
    delete sourceConfig.quietLimits;
    config = clone(sourceConfig); selectedSource = source;
    if (savedState && validSavedState(savedState)) {
      Object.assign(state, savedState);
      state.functionModes = L.FUNCTIONS.filter(mode => modesOf(savedState).includes(mode));
      $('ta-input').value = $('ta-range').value = state.ta;
      $('tw-input').value = $('tw-range').value = state.tw;
    }
    fillParameters();
    $('save-name').value = config.name;
    refreshModeButtons(); refreshConfigSelect(); update(true);
  }

  function validSavedState(value) {
    const modes = value && modesOf(value);
    return value && Array.isArray(modes) && modes.length >= 1 && modes.length <= 4 && new Set(modes).size === modes.length && modes.every(mode => L.FUNCTIONS.includes(mode)) && modes.includes(value.functionMode) && L.MODES.includes(value.mode) && L.FUNCTIONS.includes(value.functionMode) &&
      Number.isFinite(value.ta) && value.ta >= -30 && value.ta <= 45 && Number.isFinite(value.tw) && value.tw >= 0 && value.tw <= 80 &&
      (modes.includes('quiet') ? [0, 1, 2].includes(value.quietLevel) : value.quietLevel === -1);
  }

  function renderModeLegend() {
    const legend = $('mode-legend'); legend.replaceChildren();
    for (const mode of selectedModes()) {
      const palette = window.FrequencySurface.palette[mode];
      const item = document.createElement('span'); item.className = 'mode-legend-item'; item.dataset.functionMode = mode;
      const name = document.createElement('strong'); name.textContent = palette.label;
      const upper = document.createElement('i'); upper.style.backgroundColor = palette.upper; upper.title = `${palette.label} 控制上限`;
      const lower = document.createElement('i'); lower.style.backgroundColor = palette.lower; lower.title = `${palette.label} 下限`;
      item.append(name, upper, document.createTextNode('上限'), lower, document.createTextNode('下限')); legend.append(item);
    }
    $('overlap-note').hidden = selectedModes().length < 2;
  }

  function renderComparison(results) {
    $('metrics-caption').textContent = `当前读数：${FUNCTION_NAMES[state.functionMode]}${selectedModes().length > 1 ? ` · 已选择 ${selectedModes().length} 个模式` : ''}`;
    const palette = window.FrequencySurface.palette[state.functionMode];
    document.querySelector('.upper-metric strong').style.color = palette.upper;
    document.querySelector('.upper-metric .metric-label i').style.backgroundColor = palette.upper;
    document.querySelector('.lower-metric strong').style.color = palette.lower;
    document.querySelector('.lower-metric .metric-label i').style.backgroundColor = palette.lower;
    $('multi-query').hidden = selectedModes().length < 2;
    const body = $('comparison-results'); body.replaceChildren();
    for (const functionMode of selectedModes()) {
      const result = results && results.find(item => item.functionMode === functionMode).result;
      const colors = window.FrequencySurface.palette[functionMode];
      const row = document.createElement('tr'); row.dataset.functionMode = functionMode;
      row.classList.toggle('current', functionMode === state.functionMode);
      row.style.setProperty('--upper-color', colors.upper); row.style.setProperty('--lower-color', colors.lower);
      const heading = document.createElement('td');
      const button = document.createElement('button'); button.type = 'button';
      const dot = document.createElement('i'); dot.setAttribute('aria-hidden', 'true');
      button.append(dot, document.createTextNode(`${colors.label}${functionMode === 'quiet' ? ` ${state.quietLevel}档` : ''}`));
      button.setAttribute('aria-label', `查看 ${colors.label} 的频率读数`);
      button.addEventListener('click', () => { state.functionMode = functionMode; update(); });
      heading.append(button); row.append(heading);
      for (const value of result ? [result.upperFormula, result.upper, result.lower, `${result.lower}–${result.upper}`] : ['—', '—', '—', '—']) {
        const cell = document.createElement('td'); cell.textContent = `${value}${result ? ' Hz' : ''}`; row.append(cell);
      }
      body.append(row);
    }
  }

  function readQuery() {
    const ta = $('ta-input').value.trim() === '' ? NaN : Number($('ta-input').value);
    const tw = $('tw-input').value.trim() === '' ? NaN : Number($('tw-input').value);
    const badTa = !Number.isFinite(ta) || ta < -30 || ta > 45;
    const badTw = !Number.isFinite(tw) || tw < 0 || tw > 80;
    $('ta-input').setAttribute('aria-invalid', String(badTa));
    $('tw-input').setAttribute('aria-invalid', String(badTw));
    $('query-error').hidden = !badTa && !badTw;
    $('query-error').textContent = [badTa ? '环温请输入 −30～45℃。' : '', badTw ? '出水温度请输入 0～80℃。' : ''].filter(Boolean).join(' ');
    return { valid: !badTa && !badTw, ta, tw };
  }

  function update(rebuild = false) {
    meshDirty = meshDirty || rebuild;
    const parameters = readParameters();
    const issues = L.validateParameters(parameters);
    const badFields = new Set(issues.flatMap(issue => issue.fields));
    for (const [id, input] of parameterInputs) input.setAttribute('aria-invalid', String(badFields.has(id)));
    $('parameter-errors').hidden = !issues.length;
    $('parameter-errors').textContent = issues.map(issue => issue.message).join(' ');
    const query = readQuery();
    const invalid = issues.length > 0 || !query.valid;
    $('save-record').disabled = invalid || !database || saving;
    $('plot-status').hidden = !invalid;
    $('plot-status').textContent = issues.length ? '参数待修正 · 曲面保留上一次有效结果' : '温度待修正 · 曲面保留上一次有效结果';
    const modified = L.PARAMETERS.some(({ id }) => parameters[id] !== sourceConfig.parameters[id]);
    $('parameter-status').textContent = issues.length ? '参数待修正' : modified ? '参数已修改 · 未保存' : '28 个参数';
    $('parameter-status').classList.toggle('modified', modified);
    if (invalid) {
      for (const id of ['upper-result', 'lower-result', 'range-result']) $(id).textContent = '—';
      $('upper-detail').textContent = '修正输入后自动计算';
      $('lower-detail').textContent = '修正输入后自动计算';
      $('range-detail').textContent = '等待有效输入';
      $('priority-notice').hidden = true;
      renderComparison(null);
      return false;
    }
    config.parameters = parameters;
    state.ta = query.ta; state.tw = query.tw;
    $('ta-range').value = state.ta; $('tw-range').value = state.tw;
    const results = selectedModes().map(functionMode => ({ functionMode, result: L.calculate(config, perModeState(functionMode), quietLimits) }));
    const result = results.find(item => item.functionMode === state.functionMode).result;
    const quietResult = results.find(item => item.functionMode === 'quiet');
    renderComparison(results);
    $('upper-result').textContent = result.upper;
    $('lower-result').textContent = result.lower;
    $('range-result').textContent = `${result.lower}–${result.upper}`;
    $('upper-detail').textContent = `公式上限 ${result.upperFormula} Hz${result.limitedByMinimum ? ' · 已按下限校正' : ''}`;
    $('lower-detail').textContent = state.mode === 'cooling' ? '由当前室外环温计算' : `环温贡献 ${L.floorHz(result.lowerAmbient)} · 水温贡献 ${L.floorHz(result.lowerWater)} Hz`;
    $('range-detail').textContent = result.limitedByMinimum ? '下限优先 · 按下限频率控制' : '下限优先 · 结果向下取整';
    const limited = results.filter(item => item.result.limitedByMinimum);
    $('priority-notice').hidden = !limited.length;
    $('priority-notice').textContent = limited.map(item => `${window.FrequencySurface.palette[item.functionMode].label} 已应用下限优先：公式上限取整为 ${item.result.upperFormula} Hz，下限取整为 ${item.result.lower} Hz，按下限 ${item.result.lower} Hz 控制。${item.result.quietCap !== null ? `静音上限 ${item.result.quietCap} Hz 也服从此规则。` : ''}`).join(' ');
    $('config-meta').textContent = `机型制热量 ${config.heatingCapacityKw} kW · 静音分组 ${L.capacityBand(config.heatingCapacityKw)} kW`;
    $('quiet-help').textContent = !quietResult ? '仅 Quiet 模式可选择 0～2 档。' : `Quiet 当前档上限 ${quietResult.result.quietCap} Hz · 其他模式静音关闭`;
    $('water-help').textContent = state.mode === 'cooling' ? '制冷上下限不依赖水温，曲面沿水温轴保持不变。' : '输入温度后，图中自动定位当前工况。';
    $('chart-description').textContent = `${MODE_NAMES[state.mode]} · ${selectedModes().map(mode => window.FrequencySurface.palette[mode].label).join(' + ')}${quietResult ? ` · 静音 ${state.quietLevel} 档` : ''}`;
    $('point-label').textContent = `TA ${state.ta}℃ / 出水 ${state.tw}℃`;
    $('surface-canvas').setAttribute('aria-label', `${$('chart-description').textContent}的三维频率曲面。横轴环温 −30～45℃，纵深轴出水温度 0～80℃，竖轴频率。当前 TA ${state.ta}℃、出水 ${state.tw}℃。${results.map(item => `${window.FrequencySurface.palette[item.functionMode].label} 控制上限 ${item.result.upper} Hz、下限 ${item.result.lower} Hz`).join('；')}。上限暖色，下限冷色，实线标示拐点。拖动或方向键旋转，滚轮或加减键缩放，Home 复位。`);
    renderRuleSummary(result);
    if (meshDirty) { surface.setData(clone(config), state, quietLimits); meshDirty = false; }
    else surface.setPoint(state);
    return true;
  }

  function renderRuleSummary(result) {
    let upper;
    if (state.mode === 'dhw') {
      upper = state.functionMode === 'boost' ? '热水 Boost 沿用制热 Boost 上限' : state.functionMode === 'normal' ? '热水 Normal 沿用制热 Normal 上限' : '热水 ECO 上限 = (制热 Normal 上限 + 当前 Fh_min) ÷ 2';
    } else if (state.functionMode === 'boost') upper = `${MODE_NAMES[state.mode]} Boost 按环温分段插值`;
    else if (state.functionMode === 'normal') upper = state.mode === 'heating' ? '制热 Normal：TA ≥ P264 时应用 P270 降低比例，否则沿用 Boost' : '制冷 Normal = Boost × (1 − P282 / 100)';
    else upper = `${MODE_NAMES[state.mode]} ECO 按环温分段插值`;
    if (state.functionMode === 'quiet') upper += `；Quiet 在 ECO 基础上限幅至 ${result.quietCap} Hz`;
    const lower = state.mode === 'cooling' ? '制冷下限按环温五段计算，出水温度不参与计算' : '制热 / 热水下限 = max(环温下限 A, 出水温下限 B)';
    $('calculation-summary').textContent = `${selectedModes().length > 1 ? `所选 ${selectedModes().length} 个功能模式同时显示；以下为 ${window.FrequencySurface.palette[state.functionMode].label} 的规则。` : ''}${upper}。${lower}。仅在最终输出时向下取整。`;
  }

  // IndexedDB 事务完成后才报告保存成功，防止请求成功但事务最终回滚。
  function transaction(mode, operation) {
    return new Promise((resolve, reject) => {
      let result;
      const tx = database.transaction('records', mode);
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(tx.error || new Error('本地存储事务被中止。'));
      tx.onerror = () => reject(tx.error || new Error('本地存储读写失败。'));
      const request = operation(tx.objectStore('records'));
      request.onsuccess = () => { result = request.result; };
    });
  }

  async function initDatabase() {
    try {
      database = await new Promise((resolve, reject) => {
        if (!window.indexedDB) return reject(new Error('浏览器不支持 IndexedDB。'));
        const request = indexedDB.open('compressor-frequency-lab', 1);
        request.onupgradeneeded = () => {
          if (!request.result.objectStoreNames.contains('records')) request.result.createObjectStore('records', { keyPath: 'id', autoIncrement: true });
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error || new Error('无法打开 IndexedDB。'));
        request.onblocked = () => reject(new Error('数据库升级被其他窗口阻止，请关闭同工具的其他窗口后刷新。'));
      });
      database.onversionchange = () => { database.close(); database = null; $('database-status').textContent = '数据库已更新，请刷新页面'; $('database-status').className = 'database-status error'; update(); };
      await refreshHistory();
      $('database-status').textContent = '● IndexedDB 已连接';
      $('database-status').className = 'database-status ready';
    } catch (error) {
      database = null;
      $('database-status').textContent = `本地保存不可用：${error.message || '请检查浏览器存储权限'}`;
      $('database-status').className = 'database-status error';
      $('save-description').textContent = '当前浏览器无法连接 IndexedDB';
    }
    update();
  }

  async function refreshHistory() {
    const all = await transaction('readonly', store => store.getAll());
    records = all.filter(record => record && record.schemaVersion === 1 && typeof record.name === 'string' && !L.validateConfig(record.config).length && validSavedState(record.state));
    records.sort((a, b) => b.id - a.id);
    renderHistory(); refreshConfigSelect();
  }

  function renderHistory() {
    $('history-count').textContent = $('nav-history-count').textContent = records.length;
    const list = $('history-list'); list.replaceChildren();
    if (!records.length) {
      const empty = document.createElement('div'); empty.className = 'empty-history';
      empty.innerHTML = '<span aria-hidden="true">▤</span><strong>还没有保存记录</strong><p>调整参数后，点击“保存到历史”保留当前方案。</p>';
      list.append(empty); return;
    }
    for (const record of records) {
      const card = document.createElement('article'); card.className = 'history-record';
      const restore = document.createElement('button'); restore.type = 'button'; restore.className = 'history-restore';
      restore.setAttribute('aria-label', `恢复记录：${record.name}`);
      const title = document.createElement('strong'); title.textContent = record.name;
      const savedModes = modesOf(record.state);
      const detail = document.createElement('p'); detail.textContent = `${record.config.heatingCapacityKw} kW · ${MODE_NAMES[record.state.mode]} · ${savedModes.map(mode => window.FrequencySurface.palette[mode].label).join(' + ')}${savedModes.includes('quiet') ? ` · 静音 ${record.state.quietLevel} 档` : ''}`;
      const point = document.createElement('p'); point.textContent = `TA ${record.state.ta}℃ / 出水 ${record.state.tw}℃ · 28 个 P 参数`;
      const time = document.createElement('time'); time.dateTime = record.createdAt;
      time.textContent = new Date(record.createdAt).toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
      restore.append(title, detail, point, time); restore.addEventListener('click', () => restoreRecord(record));
      const remove = document.createElement('button'); remove.type = 'button'; remove.className = 'history-delete';
      remove.textContent = '×'; remove.title = `删除记录：${record.name}`; remove.setAttribute('aria-label', remove.title);
      remove.addEventListener('click', async () => {
        remove.disabled = true;
        try {
          await transaction('readwrite', store => store.delete(record.id));
          await refreshHistory();
          notify(`已删除“${record.name}”`);
        } catch (error) { remove.disabled = false; notify(`删除失败：${error.message}`); }
      });
      card.append(restore, remove); list.append(card);
    }
  }

  async function saveRecord() {
    if (saving || !database) return;
    clearTimeout(parameterTimer);
    if (!update(true)) return;
    const name = $('save-name').value.trim();
    if (!name) { notify('请先输入记录名称'); $('save-name').focus(); return; }
    saving = true; $('save-record').disabled = true; $('save-record').textContent = '正在保存…';
    const saved = { schemaVersion: 1, name, createdAt: new Date().toISOString(), config: { ...clone(config), name }, state: clone(state) };
    try {
      const id = await transaction('readwrite', store => store.add(saved));
      selectedSource = `history:${id}`;
      sourceConfig = clone(saved.config); config = clone(saved.config);
      await refreshHistory();
      notify(`已保存“${name}”`);
    } catch (error) { notify(`保存失败：${error.message || '本地存储空间不足或权限受限'}`); }
    finally { saving = false; $('save-record').textContent = '＋ 保存到历史'; update(); }
  }

  function bindEvents() {
    $('config-select').addEventListener('change', event => {
      const source = event.target.value;
      if (source.startsWith('file:')) loadConfig(fileConfigs.find(item => `file:${item.id}` === source), source);
      if (source.startsWith('history:')) restoreRecord(records.find(item => `history:${item.id}` === source));
    });
    for (const button of document.querySelectorAll('[data-mode]')) button.addEventListener('click', () => {
      state.mode = button.dataset.mode; refreshModeButtons(); update(true);
    });
    for (const button of document.querySelectorAll('[data-function]')) button.addEventListener('click', event => {
      const next = button.dataset.function;
      const hadQuiet = state.functionModes.includes('quiet');
      if (event.ctrlKey || event.metaKey) {
        if (state.functionModes.includes(next)) {
          if (state.functionModes.length === 1) return;
          state.functionModes = state.functionModes.filter(mode => mode !== next);
          if (state.functionMode === next) state.functionMode = state.functionModes[state.functionModes.length - 1];
        } else { state.functionModes.push(next); state.functionMode = next; }
      } else { state.functionModes = [next]; state.functionMode = next; }
      state.functionModes = selectedModes();
      if (state.functionModes.includes('quiet') && !hadQuiet) state.quietLevel = 0;
      refreshModeButtons(); update(true);
    });
    $('quiet-level').addEventListener('change', event => { state.quietLevel = Number(event.target.value); update(true); });
    for (const key of ['ta', 'tw']) {
      $(`${key}-input`).addEventListener('input', () => update());
      $(`${key}-range`).addEventListener('input', event => { $(`${key}-input`).value = event.target.value; update(); });
    }
    for (const tab of document.querySelectorAll('[data-group][role=tab]')) {
      tab.addEventListener('click', () => switchParameterGroup(tab.dataset.group));
      tab.addEventListener('keydown', event => {
        if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
        event.preventDefault();
        const groups = ['heating', 'cooling', 'minimum'];
        switchParameterGroup(groups[(groups.indexOf(parameterGroup) + (event.key === 'ArrowRight' ? 1 : 2)) % 3]);
        $(`tab-${parameterGroup}`).focus();
      });
    }
    $('restore-config').addEventListener('click', () => {
      config = clone(sourceConfig); fillParameters(); update(true); notify('已恢复所选配置的 P 参数');
    });
    $('reset-view').addEventListener('click', () => surface.resetView());
    $('top-view').addEventListener('click', () => surface.resetView(true));
    for (const id of ['show-upper', 'show-lower']) $(id).addEventListener('change', () => {
      if (!$('show-upper').checked && !$('show-lower').checked) $(id).checked = true;
      surface.setVisibility($('show-upper').checked, $('show-lower').checked);
    });
    $('show-breaks').addEventListener('change', () => surface.setBreakVisibility($('show-breaks').checked));
    $('save-record').addEventListener('click', saveRecord);
  }

  try {
    if (!L || !window.FrequencySurface || !window.SurfaceFeatures) throw new Error('计算或绘图脚本未加载，请确保所有文件放在同一目录。');
    fileConfigs = window.COMPRESSOR_CONFIGS;
    if (!Array.isArray(fileConfigs) || !fileConfigs.length) throw new Error('config.js 至少需要一组机型配置。');
    quietLimits = window.quietLimits;
    const quietIssues = L.validateQuietLimits(quietLimits);
    if (quietIssues.length) throw new Error(`config.js 公用 window.quietLimits：${quietIssues.map(issue => issue.message).join(' ')}`);
    const ids = new Set();
    for (const item of fileConfigs) {
      if (!item || typeof item.id !== 'string' || !item.id.trim() || ids.has(item.id)) throw new Error('config.js 中每组配置需要一个不重复的字符串 id。');
      if (typeof item.name !== 'string' || !item.name.trim()) throw new Error('config.js 的每组配置需要 name 名称。');
      const issues = L.validateConfig(item);
      if (issues.length) throw new Error(`${item.name}：${issues.map(issue => issue.message).join(' ')}`);
      ids.add(item.id);
    }
    createParameterInputs();
    surface = new window.FrequencySurface($('surface-canvas'));
    bindEvents(); loadConfig(fileConfigs[0], `file:${fileConfigs[0].id}`);
    initDatabase();
  } catch (error) { showFatal(`工具启动失败：${error.message}`); }
})();

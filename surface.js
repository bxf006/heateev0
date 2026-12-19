/**
 * 离线 Canvas 三维曲面绘制器，无 CDN / WebGL / 第三方依赖。
 * 绘图只读取 calculations.js 的计算结果；修改业务公式请编辑 calculations.js。
 * 使用正交投影和按深度排序的网格面；曲面与定位点均使用最终整数频率。
 */
(function () {
  'use strict';
  const L = window.CompressorLogic;
  const TA_MIN = -30, TA_MAX = 45, TW_MAX = 80;
  const PALETTE = {
    boost: { label: 'Boost', upper: '#d74c35', lower: '#3275d7' },
    normal: { label: 'Normal', upper: '#dc7c22', lower: '#1398b0' },
    eco: { label: 'ECO', upper: '#bd9319', lower: '#168a75' },
    quiet: { label: 'Quiet', upper: '#c65b70', lower: '#6864bd' }
  };
  const functionState = (state, functionMode) => ({ ...state, functionMode, quietLevel: functionMode === 'quiet' ? state.quietLevel : -1 });

  class FrequencySurface {
    constructor(canvas) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.rotation = -0.72;
      this.elevation = 0.54;
      this.zoom = 1;
      this.visible = { upper: true, lower: true };
      this.showBreaks = true;
      this.width = 0;
      this.height = 0;
      this.pendingFrame = 0;
      this.drag = null;
      this.bindEvents();
      this.observer = new ResizeObserver(() => this.resize());
      this.observer.observe(canvas.parentElement);
      this.resize();
    }

    bindEvents() {
      const canvas = this.canvas;
      canvas.addEventListener('pointerdown', event => {
        if (event.button !== 0) return;
        this.drag = { x: event.clientX, y: event.clientY, rotation: this.rotation, elevation: this.elevation };
        canvas.setPointerCapture(event.pointerId);
      });
      canvas.addEventListener('pointermove', event => {
        if (!this.drag) return;
        this.rotation = this.drag.rotation + (event.clientX - this.drag.x) * 0.008;
        this.elevation = Math.min(1.48, Math.max(0.15, this.drag.elevation + (event.clientY - this.drag.y) * 0.006));
        this.schedule();
      });
      const stop = () => { this.drag = null; };
      canvas.addEventListener('pointerup', stop);
      canvas.addEventListener('pointercancel', stop);
      canvas.addEventListener('lostpointercapture', stop);
      canvas.addEventListener('wheel', event => {
        event.preventDefault();
        this.zoom = Math.min(1.6, Math.max(0.6, this.zoom * Math.exp(-event.deltaY * 0.001)));
        this.schedule();
      }, { passive: false });
      canvas.addEventListener('keydown', event => {
        if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', '+', '=', '-', 'Home'].includes(event.key)) return;
        event.preventDefault();
        if (event.key === 'Home') return this.resetView();
        if (event.key === 'ArrowLeft') this.rotation -= 0.1;
        if (event.key === 'ArrowRight') this.rotation += 0.1;
        if (event.key === 'ArrowUp') this.elevation = Math.min(1.48, this.elevation + 0.08);
        if (event.key === 'ArrowDown') this.elevation = Math.max(0.15, this.elevation - 0.08);
        if (event.key === '+' || event.key === '=') this.zoom = Math.min(1.6, this.zoom + 0.08);
        if (event.key === '-') this.zoom = Math.max(0.6, this.zoom - 0.08);
        this.schedule();
      });
      canvas.addEventListener('dblclick', () => this.resetView());
    }

    resize() {
      const rect = this.canvas.getBoundingClientRect();
      this.width = rect.width;
      this.height = rect.height;
      this.dpr = Math.min(window.devicePixelRatio || 1, 2);
      this.canvas.width = Math.round(rect.width * this.dpr);
      this.canvas.height = Math.round(rect.height * this.dpr);
      this.schedule();
    }

    resetView(top = false) {
      this.rotation = -0.72;
      this.elevation = top ? 1.45 : 0.54;
      this.zoom = 1;
      this.schedule();
    }

    // 除均匀网格外，补入所有分段节点及其左侧邻点，保留 Normal 阈值跳变。
    setData(config, state, quietLimits) {
      this.config = config;
      this.quietLimits = quietLimits;
      this.state = { ...state };
      const p = config.parameters;
      const samples = new Set(Array.from({ length: 31 }, (_, i) => TA_MIN + i * 2.5));
      for (const value of [-15, 5, 15, 35, p.P263, p.P264, p.P265, p.P266, p.P271, p.P272, p.P278, p.P279, p.P283, p.P284, p.P293]) {
        for (const point of [value - 0.001, value]) if (point >= TA_MIN && point <= TA_MAX) samples.add(point);
      }
      this.xs = [...samples].sort((a, b) => a - b);
      this.ys = Array.from({ length: 33 }, (_, i) => i * 2.5);
      this.series = [];
      this.groups = [];
      let maximum = 0;
      for (const functionMode of state.functionModes || [state.functionMode]) {
        const selected = functionState(state, functionMode);
        const grids = { upper: [], lower: [] };
        for (const y of this.ys) {
          const upper = [], lower = [];
          for (const x of this.xs) {
            const result = L.calculate(config, { ...selected, ta: x, tw: y }, this.quietLimits);
            upper.push(result.upper); lower.push(result.lower);
            maximum = Math.max(maximum, result.upper, result.lower);
          }
          grids.upper.push(upper); grids.lower.push(lower);
        }
        this.series.push({ functionMode, grids });
      }
      // 相同的上下限曲面合并成一张网格，用分色条带表示重合的多个模式。
      const grouped = new Map();
      for (const item of this.series) for (const type of ['lower', 'upper']) {
        const grid = item.grids[type];
        const key = `${type}:${grid.map(row => row.join(',')).join(';')}`;
        if (grouped.has(key)) grouped.get(key).modes.push(item.functionMode);
        else grouped.set(key, { type, grid, modes: [item.functionMode] });
      }
      this.groups = [...grouped.values()];
      const breakGroups = new Map();
      for (const item of this.series) {
        for (const feature of window.SurfaceFeatures.buildBreakLines(config, functionState(state, item.functionMode), this.quietLimits)) {
          const key = `${feature.kind}:${feature.points.map(point => point.map(x => x.toFixed(6)).join(',')).join(';')}`;
          if (breakGroups.has(key)) breakGroups.get(key).modes.push(item.functionMode);
          else breakGroups.set(key, { ...feature, modes: [item.functionMode] });
        }
      }
      this.breakLines = [...breakGroups.values()];
      this.canvas.dataset.surfaceCount = this.series.length * 2;
      this.canvas.dataset.distinctSurfaceCount = this.groups.length;
      this.canvas.dataset.breakLineCount = this.breakLines.length;
      this.zMax = Math.max(10, Math.ceil(maximum * 1.08 / 10) * 10);
      this.setPoint(state);
    }

    setPoint(state) {
      this.point = { ta: state.ta, tw: state.tw, results: this.series.map(item => ({ functionMode: item.functionMode, result: L.calculate(this.config, functionState(state, item.functionMode), this.quietLimits) })) };
      this.schedule();
    }

    setVisibility(upper, lower) {
      this.visible = { upper, lower };
      this.schedule();
    }

    setBreakVisibility(visible) { this.showBreaks = visible; this.schedule(); }

    schedule() {
      if (this.pendingFrame) return;
      this.pendingFrame = requestAnimationFrame(() => { this.pendingFrame = 0; this.draw(); });
    }

    project(ta, tw, hz) {
      const x = (ta - TA_MIN) / (TA_MAX - TA_MIN) * 2 - 1;
      const y = tw / TW_MAX * 2 - 1;
      const z = hz / this.zMax * 1.55 - 0.7;
      const rx = x * this.cosR - y * this.sinR;
      const ry = x * this.sinR + y * this.cosR;
      return {
        x: this.width / 2 + rx * this.scaleX,
        y: this.height / 2 + 8 + (-ry * this.sinE - z * this.cosE) * this.scale,
        depth: ry * this.cosE - z * this.sinE
      };
    }

    line(a, b, color, width = 1, dashed = false) {
      const ctx = this.ctx;
      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.setLineDash(dashed ? [4, 4] : []);
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
      ctx.setLineDash([]);
    }

    text(text, point, dx = 0, dy = 0, align = 'center', color = '#8b9bad', size = 9) {
      const ctx = this.ctx;
      ctx.font = `${size}px "Segoe UI", "Microsoft YaHei", sans-serif`;
      ctx.textAlign = align;
      ctx.textBaseline = 'middle';
      ctx.fillStyle = color;
      ctx.fillText(text, point.x + dx, point.y + dy);
    }

    drawGround() {
      const ctx = this.ctx;
      const corners = [[-30, 0], [45, 0], [45, 80], [-30, 80]].map(([ta, tw]) => this.project(ta, tw, 0));
      ctx.beginPath();
      corners.forEach((point, i) => i ? ctx.lineTo(point.x, point.y) : ctx.moveTo(point.x, point.y));
      ctx.closePath(); ctx.fillStyle = '#f6f9fd'; ctx.fill();
      for (const ta of [-30, -15, 0, 15, 30, 45]) this.line(this.project(ta, 0, 0), this.project(ta, 80, 0), '#e4ebf3', 0.8);
      for (const tw of [0, 20, 40, 60, 80]) this.line(this.project(-30, tw, 0), this.project(45, tw, 0), '#e4ebf3', 0.8);
      for (let i = 0; i <= 5; i++) {
        const hz = this.zMax * i / 5;
        this.line(this.project(-30, 0, hz), this.project(-30, 80, hz), '#e9eef5', 0.8);
        this.line(this.project(-30, 80, hz), this.project(45, 80, hz), '#edf1f7', 0.7);
      }
    }

    drawAxes() {
      const origin = this.project(-30, 0, 0);
      this.line(origin, this.project(45, 0, 0), '#b9c7d6');
      this.line(this.project(45, 0, 0), this.project(45, 80, 0), '#b9c7d6');
      this.line(origin, this.project(-30, 0, this.zMax), '#b9c7d6');
      for (const ta of [-30, -15, 0, 15, 30, 45]) this.text(String(ta), this.project(ta, 0, 0), 0, 13);
      for (const tw of [0, 20, 40, 60, 80]) this.text(String(tw), this.project(45, tw, 0), 15, 5, 'left');
      for (let i = 0; i <= 5; i++) {
        const hz = this.zMax * i / 5;
        this.text(String(Math.round(hz * 10) / 10), this.project(-30, 0, hz), -9, 0, 'right');
      }
      this.text('环温 TA / ℃', this.project(7.5, 0, 0), -5, 34, 'center', '#74869b', 10);
      this.text('出水温度 / ℃', this.project(45, 43, 0), 35, 24, 'left', '#74869b', 10);
      this.text('频率 / Hz', this.project(-30, 0, this.zMax), -5, -18, 'center', '#74869b', 10);
    }

    drawSurfaces() {
      const faces = [];
      for (const group of this.groups) {
        const { type, grid, modes } = group;
        if (!this.visible[type]) continue;
        const vertices = grid.map((row, j) => row.map((hz, i) => this.project(this.xs[i], this.ys[j], hz)));
        for (let j = 0; j < this.ys.length - 1; j++) {
          for (let i = 0; i < this.xs.length - 1; i++) {
            const points = [vertices[j][i], vertices[j][i + 1], vertices[j + 1][i + 1], vertices[j + 1][i]];
            const hz = (grid[j][i] + grid[j][i + 1] + grid[j + 1][i + 1] + grid[j + 1][i]) / 4;
            const functionMode = modes[Math.floor(j / 3) % modes.length];
            faces.push({ points, type, color: PALETTE[functionMode][type], height: hz / this.zMax, depth: points.reduce((sum, point) => sum + point.depth, 0) / 4 });
          }
        }
      }
      faces.sort((a, b) => b.depth - a.depth || (a.type === b.type ? 0 : a.type === 'lower' ? -1 : 1));
      const ctx = this.ctx;
      for (const face of faces) {
        ctx.beginPath();
        face.points.forEach((point, i) => i ? ctx.lineTo(point.x, point.y) : ctx.moveTo(point.x, point.y));
        ctx.closePath();
        const rgb = [1, 3, 5].map(offset => parseInt(face.color.slice(offset, offset + 2), 16));
        const blend = 0.3 + face.height * 0.25;
        ctx.fillStyle = `rgba(${rgb.map(value => Math.round(value + (255 - value) * blend)).join(',')},${this.series.length > 1 ? 0.72 : 0.88})`;
        ctx.fill();
        ctx.strokeStyle = `${face.color}30`;
        ctx.lineWidth = 0.45;
        ctx.stroke();
      }
    }

    drawBreakLines() {
      if (!this.showBreaks) return;
      for (const feature of this.breakLines) {
        if (!this.visible[feature.kind]) continue;
        for (let i = 0; i < feature.points.length - 1; i++) {
          const a = feature.points[i], b = feature.points[i + 1];
          const mode = feature.modes[Math.floor((a[1] + b[1]) / 15) % feature.modes.length];
          const selected = functionState(this.state, mode);
          const ra = L.calculate(this.config, { ...selected, ta: a[0], tw: a[1] }, this.quietLimits);
          const rb = L.calculate(this.config, { ...selected, ta: b[0], tw: b[1] }, this.quietLimits);
          const start = this.project(a[0], a[1], ra[feature.kind]);
          const end = this.project(b[0], b[1], rb[feature.kind]);
          this.line(start, end, '#ffffffa0', 2.7);
          this.line(start, end, PALETTE[mode][feature.kind], 1.35);
        }
      }
    }

    pointLabel(text, point, side, color, labelY) {
      const ctx = this.ctx;
      ctx.font = '600 10px "Segoe UI", "Microsoft YaHei", sans-serif';
      const width = ctx.measureText(text).width + 14;
      const x = Math.max(5, Math.min(this.width - width - 5, side === 'left' ? point.x - width - 9 : point.x + 9));
      const y = Math.max(5, Math.min(this.height - 25, labelY === undefined ? point.y - 23 : labelY));
      this.line(point, { x: side === 'left' ? x + width : x, y: y + 12 }, `${color}90`, 0.7);
      ctx.shadowColor = '#23395416'; ctx.shadowBlur = 7; ctx.shadowOffsetY = 2;
      ctx.fillStyle = '#ffffff';
      ctx.beginPath(); ctx.roundRect(x, y, width, 23, 5); ctx.fill();
      ctx.shadowColor = 'transparent'; ctx.shadowBlur = 0; ctx.shadowOffsetY = 0;
      this.text(text, { x: x + width / 2, y: y + 12 }, 0, 0, 'center', color, 10);
    }

    drawPoint() {
      const { ta, tw, results } = this.point;
      const ground = this.project(ta, tw, 0);
      this.line(ground, this.project(ta, 0, 0), '#8c9fb9', 1, true);
      this.line(ground, this.project(45, tw, 0), '#8c9fb9', 1, true);
      const top = this.project(ta, tw, Math.max(...results.map(item => item.result.upper)));
      this.line(ground, top, '#596d8d', 1.1, true);
      for (const type of ['upper', 'lower']) {
        if (!this.visible[type]) continue;
        const grouped = new Map();
        for (const item of results) {
          const value = item.result[type];
          if (grouped.has(value)) grouped.get(value).modes.push(item.functionMode);
          else grouped.set(value, { value, modes: [item.functionMode] });
        }
        const points = [...grouped.values()].map(item => ({ ...item, point: this.project(ta, tw, item.value) })).sort((a, b) => a.point.y - b.point.y);
        let lastY = -25;
        for (const item of points) { item.labelY = Math.max(lastY + 26, item.point.y - 23); lastY = item.labelY; }
        const shift = Math.max(0, lastY - (this.height - 28));
        for (const item of points) {
          const color = PALETTE[item.modes[0]][type];
          const point = item.point, ctx = this.ctx;
          ctx.beginPath(); ctx.arc(point.x, point.y, 7, 0, Math.PI * 2); ctx.fillStyle = `${color}22`; ctx.fill();
          for (let i = 0; i < item.modes.length; i++) {
            ctx.beginPath(); ctx.moveTo(point.x, point.y); ctx.arc(point.x, point.y, 4, i / item.modes.length * Math.PI * 2, (i + 1) / item.modes.length * Math.PI * 2); ctx.closePath();
            ctx.fillStyle = PALETTE[item.modes[i]][type]; ctx.fill();
          }
          ctx.beginPath(); ctx.arc(point.x, point.y, 4, 0, Math.PI * 2); ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.3; ctx.stroke();
          let name = item.modes.map(mode => PALETTE[mode].label).join('/');
          if (this.width < 500 && name.length > 12) name = `${PALETTE[item.modes[0]].label}等${item.modes.length}模式`;
          const label = type === 'lower' && results.length > 1 ? '共用下限' : `${results.length > 1 ? `${name} ` : ''}${type === 'upper' ? '上限' : '下限'}`;
          this.pointLabel(`${label} ${item.value} Hz`, point, type === 'upper' ? 'right' : 'left', color, item.labelY - shift);
        }
      }
    }

    draw() {
      const ctx = this.ctx;
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      ctx.clearRect(0, 0, this.width, this.height);
      if (!this.groups || !this.width || !this.height) return;
      this.cosR = Math.cos(this.rotation); this.sinR = Math.sin(this.rotation);
      this.cosE = Math.cos(this.elevation); this.sinE = Math.sin(this.elevation);
      // 分别适配横向与竖向显示比例，使宽屏图表充分利用空间；坐标数值不变。
      const horizontalSpan = 2 * (Math.abs(this.sinR) + Math.abs(this.cosR));
      const verticalSpan = horizontalSpan * this.sinE + 1.55 * this.cosE;
      this.scale = (this.height - 85) / verticalSpan * this.zoom;
      this.scaleX = Math.min((this.width - 125) / horizontalSpan, this.scale / this.zoom * 2.3) * this.zoom;
      this.drawGround();
      this.drawSurfaces();
      this.drawBreakLines();
      this.drawAxes();
      this.drawPoint();
    }
  }
  FrequencySurface.palette = PALETTE;
  window.FrequencySurface = FrequencySurface;
})();

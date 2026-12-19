/**
 * 曲面拐点线：使用未取整的频率识别分段折痕，避免把每个整数台阶当作拐点。
 * 覆盖温度分界点、环温/水温下限取最大值的交界、静音限幅和下限优先交界。
 * 绘图时再按同一计算入口取整数高度；不改动实际计算公式。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./calculations.js'));
  else root.SurfaceFeatures = factory(root.CompressorLogic);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (L) {
  'use strict';
  function buildBreakLines(config, state, quietLimits) {
    const p = config.parameters;
    const cache = new Map();
    const resultAt = (ta, tw) => {
      const key = `${ta},${tw}`;
      if (!cache.has(key)) cache.set(key, L.calculate(config, { ...state, ta, tw }, quietLimits));
      return cache.get(key);
    };
    const height = (kind, ta, tw) => {
      const r = resultAt(ta, tw);
      return kind === 'lower' ? r.rawLower : Math.max(r.rawUpper, r.rawLower);
    };
    const taBreaks = state.mode === 'cooling'
      ? [p.P278, p.P279, p.P283, p.P284, p.P293, 15, 35]
      : [p.P263, p.P264, p.P265, p.P266, p.P271, p.P272, -15, 5];
    const xs = [...new Set([...Array.from({ length: 31 }, (_, i) => -30 + i * 2.5), ...taBreaks.filter(x => x >= -30 && x <= 45)])].sort((a, b) => a - b);
    const ys = Array.from({ length: 33 }, (_, i) => i * 2.5);
    const lines = [];

    function isCrease(kind, a, b) {
      const ta = (a[0] + b[0]) / 2, tw = (a[1] + b[1]) / 2;
      const length = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (length < 1e-8) return false;
      const nx = -(b[1] - a[1]) / length, ny = (b[0] - a[0]) / length;
      const eps = 0.008;
      if (ta - Math.abs(nx * eps) <= -30 || ta + Math.abs(nx * eps) >= 45 || tw - Math.abs(ny * eps) <= 0 || tw + Math.abs(ny * eps) >= 80) return false;
      const mid = height(kind, ta, tw);
      const left = height(kind, ta - nx * eps, tw - ny * eps);
      const right = height(kind, ta + nx * eps, tw + ny * eps);
      return Math.abs(left + right - 2 * mid) > eps * 0.0005;
    }

    function addLine(kind, points) {
      let part = [];
      for (let i = 0; i < points.length - 1; i++) {
        if (isCrease(kind, points[i], points[i + 1])) {
          if (!part.length) part.push(points[i]);
          part.push(points[i + 1]);
        } else if (part.length) { lines.push({ kind, points: part }); part = []; }
      }
      if (part.length) lines.push({ kind, points: part });
    }

    for (const kind of ['upper', 'lower']) {
      for (const ta of new Set(taBreaks)) if (ta > -30 && ta < 45) addLine(kind, ys.map(tw => [ta, tw]));
      if (state.mode !== 'cooling') for (const tw of [30, 50]) addLine(kind, xs.map(ta => [ta, tw]));
    }

    const contours = [
      // 下限优先带来的上限折痕。
      { kinds: ['upper'], value: (ta, tw) => { const r = resultAt(ta, tw); return r.rawUpper - r.rawLower; } }
    ];
    if (state.mode !== 'cooling') contours.push({
      kinds: ['upper', 'lower'], value: (ta, tw) => { const r = resultAt(ta, tw); return r.lowerAmbient - r.lowerWater; }
    });
    if (state.functionMode === 'quiet') {
      const cap = L.quietLimit(config, state.mode, state.quietLevel, quietLimits);
      contours.push({ kinds: ['upper'], value: (ta, tw) => L.calculate(config, { ...state, functionMode: 'eco', quietLevel: -1, ta, tw }, quietLimits).rawUpper - cap });
    }

    // 对各交界函数做等值线提取。分段节点已加入网格，线性段的根用二分定位。
    for (const contour of contours) {
      const values = ys.map(tw => xs.map(ta => contour.value(ta, tw)));
      for (let j = 0; j < ys.length - 1; j++) for (let i = 0; i < xs.length - 1; i++) {
        const corners = [[xs[i], ys[j]], [xs[i + 1], ys[j]], [xs[i + 1], ys[j + 1]], [xs[i], ys[j + 1]]];
        const fs = [values[j][i], values[j][i + 1], values[j + 1][i + 1], values[j + 1][i]];
        const intersections = [];
        const push = point => { if (!intersections.some(other => Math.hypot(other[0] - point[0], other[1] - point[1]) < 1e-7)) intersections.push(point); };
        for (let edge = 0; edge < 4; edge++) {
          const next = (edge + 1) % 4;
          let fa = fs[edge], fb = fs[next];
          if (Math.abs(fa) < 1e-9 && Math.abs(fb) < 1e-9) continue;
          if (Math.abs(fa) < 1e-9) { push(corners[edge]); continue; }
          if (Math.abs(fb) < 1e-9) { push(corners[next]); continue; }
          if (fa * fb >= 0) continue;
          let a = corners[edge], b = corners[next];
          for (let k = 0; k < 28; k++) {
            const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
            const fm = contour.value(mid[0], mid[1]);
            if (fa * fm <= 0) { b = mid; fb = fm; } else { a = mid; fa = fm; }
          }
          push([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
        }
        if (intersections.length === 2) for (const kind of contour.kinds) addLine(kind, intersections);
      }
    }
    return lines;
  }
  return { buildBreakLines };
});

/**
 * 压缩机频率计算核心。此文件不依赖 DOM、绘图或数据库，可独立阅读和测试。
 * 每一段插值均使用原始小数，最终输出时统一向下取整（Hz）。
 * “环温变化 2℃才更新”仅为页面备注，不在这里加入滞回或缓存状态。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.CompressorLogic = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const PARAMETERS = [
    ['P263', 'Boost 第 1 环温分界点', '℃', 'heating'],
    ['P264', 'Boost 第 2 环温分界点', '℃', 'heating'],
    ['P265', 'Boost 第 3 环温分界点', '℃', 'heating'],
    ['P266', 'Boost 第 4 环温分界点', '℃', 'heating'],
    ['P267', 'Boost 低环温上限', 'Hz', 'heating'],
    ['P268', 'Boost 中间段上限', 'Hz', 'heating'],
    ['P269', 'Boost 高环温上限', 'Hz', 'heating'],
    ['P270', 'Normal 上限降低比例', '%', 'heating'],
    ['P271', 'ECO 第 1 环温分界点', '℃', 'heating'],
    ['P272', 'ECO 第 2 环温分界点', '℃', 'heating'],
    ['P273', 'ECO 低环温上限', 'Hz', 'heating'],
    ['P274', 'ECO 高环温上限', 'Hz', 'heating'],
    ['P278', 'Boost 第 1 环温分界点', '℃', 'cooling'],
    ['P279', 'Boost 第 2 环温分界点', '℃', 'cooling'],
    ['P280', 'Boost 低环温上限', 'Hz', 'cooling'],
    ['P281', 'Boost 高环温上限', 'Hz', 'cooling'],
    ['P282', 'Normal 上限降低比例', '%', 'cooling'],
    ['P283', 'ECO 第 1 环温分界点', '℃', 'cooling'],
    ['P284', 'ECO 第 2 环温分界点', '℃', 'cooling'],
    ['P285', 'ECO 低环温上限', 'Hz', 'cooling'],
    ['P286', 'ECO 高环温上限', 'Hz', 'cooling'],
    ['P290', '制热 / 热水基础最小频率', 'Hz', 'minimum'],
    ['P291', '制热 / 热水超低环温最小频率', 'Hz', 'minimum'],
    ['P292', '制热 / 热水高出水温最小频率', 'Hz', 'minimum'],
    ['P293', '超低温制冷环温分界点', '℃', 'minimum'],
    ['P294', '制冷基础最小频率', 'Hz', 'minimum'],
    ['P295', '超低温制冷下限频率', 'Hz', 'minimum'],
    ['P296', '高环温制冷下限频率', 'Hz', 'minimum']
  ].map(([id, label, unit, group]) => ({ id, label, unit, group }));

  const MODES = ['heating', 'cooling', 'dhw'];
  const FUNCTIONS = ['boost', 'normal', 'eco', 'quiet'];

  function validateParameters(p) {
    const issues = [];
    for (const item of PARAMETERS) {
      const value = p && p[item.id];
      if (!Number.isFinite(value)) {
        issues.push({ fields: [item.id], message: `${item.id} 请输入有效数字。` });
      } else if ((item.unit === 'Hz' && value < 0) || (item.unit === '%' && (value < 0 || value > 100))) {
        issues.push({ fields: [item.id], message: item.unit === '%' ? `${item.id} 必须在 0～100% 之间。` : `${item.id} 频率不能小于 0 Hz。` });
      }
    }
    if (issues.some(item => /有效数字/.test(item.message))) return issues;
    const rules = [
      [['P263', 'P264'], p.P263 < p.P264, '制热 Boost 要求 P263 < P264。'],
      [['P264', 'P265'], p.P264 <= p.P265, '制热 Boost 要求 P264 ≤ P265。'],
      [['P265', 'P266'], p.P265 < p.P266, '制热 Boost 要求 P265 < P266。'],
      [['P271', 'P272'], p.P271 < p.P272, '制热 ECO 要求 P271 < P272。'],
      [['P278', 'P279'], p.P278 < p.P279, '制冷 Boost 要求 P278 < P279。'],
      [['P283', 'P284'], p.P283 < p.P284, '制冷 ECO 要求 P283 < P284。'],
      [['P293'], p.P293 < 15, '制冷下限要求 P293 < 15℃，避免插值分母为零或分段倒置。']
    ];
    for (const [fields, valid, message] of rules) if (!valid) issues.push({ fields, message });
    return issues;
  }

  function capacityBand(capacity) {
    if (!Number.isFinite(capacity) || capacity < 4 || capacity > 18) return null;
    if (capacity <= 6) return '4-6';
    if (capacity <= 9) return '7-9';
    if (capacity <= 14) return '10-14';
    return '15-18';
  }

  function validateConfig(config) {
    if (!config || typeof config !== 'object') return [{ fields: [], message: '配置内容无效。' }];
    const issues = validateParameters(config.parameters);
    const band = capacityBand(config.heatingCapacityKw);
    if (!band) issues.push({ fields: [], message: '机型制热量必须在 4～18 kW 之间。' });
    return issues;
  }

  // 静音表是独立的全局配置，不属于某一机型，也不从机型历史快照读取。
  function validateQuietLimits(quietLimits) {
    const issues = [];
    for (const mode of ['heating', 'cooling']) {
      for (const group of ['4-6', '7-9', '10-14', '15-18']) {
        const caps = quietLimits && quietLimits[mode] && quietLimits[mode][group];
        if (!Array.isArray(caps) || caps.length !== 3 || caps.some(value => !Number.isFinite(value) || value < 0)) {
          issues.push({ fields: [], message: `${mode === 'heating' ? '制热 / 热水' : '制冷'} ${group} kW 静音表需要三个非负频率。` });
        }
      }
    }
    return issues;
  }

  // 1. 制热 Boost 上限：两段线性过渡、三段平台。
  function heatingBoost(ta, p) {
    if (ta < p.P263) return p.P267;
    if (ta < p.P264) return p.P268 + (p.P267 - p.P268) * (p.P264 - ta) / (p.P264 - p.P263);
    if (ta < p.P265) return p.P268;
    if (ta < p.P266) return p.P268 - (p.P268 - p.P269) * (ta - p.P265) / (p.P266 - p.P265);
    return p.P269;
  }

  function heatingNormal(ta, p) {
    const boost = heatingBoost(ta, p);
    return ta >= p.P264 ? boost * (1 - p.P270 / 100) : boost;
  }

  function heatingEco(ta, p) {
    if (ta < p.P271) return p.P273;
    if (ta < p.P272) return p.P274 + (p.P273 - p.P274) * (p.P272 - ta) / (p.P272 - p.P271);
    return p.P274;
  }

  // 2. 制冷 Boost / ECO 上限；原文 P28492 按 P284 修正。
  function coolingBoost(ta, p) {
    if (ta < p.P278) return p.P280;
    if (ta < p.P279) return p.P281 + (p.P280 - p.P281) * (p.P279 - ta) / (p.P279 - p.P278);
    return p.P281;
  }

  function coolingEco(ta, p) {
    if (ta < p.P283) return p.P285;
    if (ta < p.P284) return p.P285 + (p.P286 - p.P285) * (ta - p.P283) / (p.P284 - p.P283);
    return p.P286;
  }

  // 3. 制热 / 热水下限：先分别计算环温与出水温对应的下限，再取最大值。
  function heatingMinimum(ta, tw, p) {
    const ambient = ta < -15 ? p.P291 : ta < 5 ? p.P290 + (p.P291 - p.P290) * (5 - ta) / 20 : p.P290;
    const water = tw <= 30 ? p.P290 : tw <= 50 ? p.P290 + (p.P292 - p.P290) * (tw - 30) / 20 : p.P292;
    return { ambient, water, value: Math.max(ambient, water) };
  }

  function coolingMinimum(ta, p) {
    if (ta < p.P293) return p.P295;
    if (ta < 15) return p.P294 + (p.P295 - p.P294) * (15 - ta) / (15 - p.P293);
    if (ta < 35) return p.P294;
    if (ta < 45) return p.P294 + (p.P296 - p.P294) * (ta - 35) / 10;
    return p.P296;
  }

  function quietLimit(config, mode, level, quietLimits) {
    if (![0, 1, 2].includes(level)) throw new RangeError('Quiet 静音档位必须是 0、1 或 2。');
    const band = capacityBand(config.heatingCapacityKw);
    const table = quietLimits && quietLimits[mode === 'cooling' ? 'cooling' : 'heating'];
    if (!band || !table || !table[band]) throw new RangeError('当前机型没有匹配的静音上限配置。');
    return table[band][level];
  }

  // 仅抵消浮点运算在整数附近的机器误差，不提前截断中间计算值。
  function floorHz(value) {
    return Math.floor(value + Number.EPSILON * Math.max(1, Math.abs(value)) * 8);
  }

  /**
   * 高频调用入口。调用前由 UI / 数据导入边界分别校验机型和公用静音表。
   * quietLimits 显式传入，使核心计算不依赖 window；忽略旧机型快照中的静音表。
   * upperFormula：公式上限；upper：执行“下限优先”后的有效上限；lower：最终下限。
   * TA1 按 TA 理解，Normal 的“TA≥＜P264”按 TA<P264 理解。
   */
  function calculate(config, state, quietLimits) {
    const { mode, functionMode, ta, tw } = state;
    const p = config.parameters;
    if (!MODES.includes(mode) || !FUNCTIONS.includes(functionMode)) throw new RangeError('无效的运行模式或功能模式。');
    if (!Number.isFinite(ta) || ta < -30 || ta > 45 || !Number.isFinite(tw) || tw < 0 || tw > 80) throw new RangeError('TA 必须在 -30～45℃，Tw_outlet 必须在 0～80℃。');
    const minimum = mode === 'cooling' ? { value: coolingMinimum(ta, p), ambient: coolingMinimum(ta, p), water: null } : heatingMinimum(ta, tw, p);
    let upper;
    if (mode === 'cooling') {
      if (functionMode === 'boost') upper = coolingBoost(ta, p);
      else if (functionMode === 'normal') upper = coolingBoost(ta, p) * (1 - p.P282 / 100);
      else upper = coolingEco(ta, p);
    } else if (mode === 'dhw') {
      if (functionMode === 'boost') upper = heatingBoost(ta, p);
      else if (functionMode === 'normal') upper = heatingNormal(ta, p);
      else upper = (heatingNormal(ta, p) + minimum.value) / 2;
    } else {
      if (functionMode === 'boost') upper = heatingBoost(ta, p);
      else if (functionMode === 'normal') upper = heatingNormal(ta, p);
      else upper = heatingEco(ta, p);
    }
    const cap = functionMode === 'quiet' ? quietLimit(config, mode, state.quietLevel, quietLimits) : null;
    if (cap !== null) upper = Math.min(upper, cap);
    return {
      upperFormula: floorHz(upper), upper: floorHz(Math.max(upper, minimum.value)), lower: floorHz(minimum.value),
      rawUpper: upper, rawLower: minimum.value, lowerAmbient: minimum.ambient, lowerWater: minimum.water,
      limitedByMinimum: minimum.value > upper, quietCap: cap
    };
  }

  return { PARAMETERS, MODES, FUNCTIONS, validateParameters, validateConfig, validateQuietLimits, capacityBand, heatingBoost, heatingNormal, heatingEco, coolingBoost, coolingEco, heatingMinimum, coolingMinimum, quietLimit, floorHz, calculate };
});

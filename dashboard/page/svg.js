/* ============================================================
   svg.js — свой SVG-хелпер «Отклика». Без библиотек.
   - Dsvg.lineChart: динамика во времени (timeseries: ось дат, серии с точками)
   - Dsvg.groupedBars: сгруппированные горизонтальные бары (compare)
   - Dsvg.histogram: гистограмма распределения
   Tooltips — минимум: SVG <title> (нативный тултип браузера).
   defensive: любые дырки в данных не роняют рендер.
   ============================================================ */
(function (global) {
  'use strict';

  var PALETTE = ['#7d7dff', '#13a976', '#bd7b18', '#d94747', '#8783ee', '#2a2978'];

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
  function num(v) { return typeof v === 'number' && isFinite(v) ? v : 0; }

  // idx → цвет серии
  global.DsvgColor = function (i) { return PALETTE[i % PALETTE.length]; };

  function fmtNum(v) {
    if (v == null) return '—';
    if (Math.abs(v) >= 1e6) return (v / 1e6).toFixed(1).replace(/\.0$/, '') + ' млн';
    if (Math.abs(v) >= 1e3) return (v / 1e3).toFixed(Math.abs(v) >= 1e5 ? 0 : 1).replace(/\.0$/, '') + ' тыс.';
    return String(Math.round(v * 10) / 10);
  }
  function fmtPct(p) {
    if (p == null || !isFinite(p)) return '—';
    return (p * 100).toFixed(1).replace(/\.0$/, '') + '%';
  }
  global.DsvgFmt = { num: fmtNum, pct: fmtPct };

  // Самый «человеческий» шаг оси из [1,2,5,10].
  function niceStep(range, target) {
    var raw = range / Math.max(1, target);
    var pow = Math.pow(10, Math.floor(Math.log10(Math.max(raw, 1e-9))));
    var r = raw / pow;
    return (r <= 1 ? 1 : r <= 2 ? 2 : r <= 5 ? 5 : 10) * pow;
  }

  function axisStyle() {
    return 'fill:currentColor;font-size:10px;opacity:.75';
  }

  /* --- fix1: подписи дат оси X (правила L0–L8 из дизайн-спеки §4.2) ------- */
  function bucketKind(s) {
    s = String(s || '');
    if (/^\d{4}-\d{2}-\d{2}/.test(s)) return 'day';
    if (/^\d{4}-\d{2}$/.test(s)) return 'month';
    if (/^\d{4}$/.test(s)) return 'year';
    return 'day';
  }
  function dateOf(s) {
    var k = bucketKind(s);
    if (k === 'month') return new Date(s + '-01T00:00:00Z');
    if (k === 'year') return new Date(s + '-01-01T00:00:00Z');
    return new Date(String(s).slice(0, 10) + 'T00:00:00Z');
  }
  function p2(v) { return ('0' + v).slice(-2); }
  function fmtFull(s) {
    var k = bucketKind(s), d = dateOf(s);
    if (isNaN(d)) return String(s);
    if (k === 'year') return String(d.getUTCFullYear());
    if (k === 'month') return p2(d.getUTCMonth() + 1) + '.' + d.getUTCFullYear();
    return p2(d.getUTCDate()) + '.' + p2(d.getUTCMonth() + 1) + '.' + d.getUTCFullYear();
  }
  function fmtDM(s) {
    var d = dateOf(s);
    return isNaN(d) ? String(s) : p2(d.getUTCDate()) + '.' + p2(d.getUTCMonth() + 1);
  }
  function fmtMY(s) {
    var d = dateOf(s);
    return p2(d.getUTCMonth() + 1) + '.' + d.getUTCFullYear();
  }
  function fmtY(s) { return String(dateOf(s).getUTCFullYear()); }

  // возвращает [{x, anchor:'start'|'middle'|'end', text}]
  function xTicks(buckets, xLeft, xRight, xPos) {
    var out = [];
    var n = buckets.length;
    if (!n) return out; // L0
    if (n === 1) { // L1
      out.push({ x: (xLeft + xRight) / 2, anchor: 'middle', text: fmtFull(buckets[0]) });
      return out;
    }
    var d0 = dateOf(buckets[0]), d1 = dateOf(buckets[n - 1]);
    var span = Math.round((d1 - d0) / 86400000); // L3, дней
    // L4: деградация ширины — две полные метки не влезают
    if (xRight - xLeft < 140) {
      if (d0.getTime() === d1.getTime()) {
        out.push({ x: (xLeft + xRight) / 2, anchor: 'middle', text: fmtFull(buckets[0]) });
      } else if (d0.getUTCFullYear() === d1.getUTCFullYear()) {
        out.push({ x: (xLeft + xRight) / 2, anchor: 'middle',
          text: fmtDM(buckets[0]) + '–' + fmtFull(buckets[n - 1]) });
      } else {
        out.push({ x: (xLeft + xRight) / 2, anchor: 'middle',
          text: fmtFull(buckets[0]) + '–' + fmtFull(buckets[n - 1]) });
      }
      return out;
    }
    // L2: всегда — крайние полные
    out.push({ x: xLeft, anchor: 'start', text: fmtFull(buckets[0]) });
    if (span < 2) {
      // L5: диапазон < 2 дней — компактный маркер вместо полной правой даты
      out.push({ x: xRight, anchor: 'end', text: '→ ' + Math.max(1, Math.round(span)) + ' д.' });
      return out;
    }
    out.push({ x: xRight, anchor: 'end', text: fmtFull(buckets[n - 1]) });
    // L6: короткий диапазон — одна промежуточная ДД.ММ в середине
    if (span <= 7) {
      var mid = Math.round((n - 1) / 2);
      if (mid > 0 && mid < n - 1) out.push({ x: xPos(mid), anchor: 'middle', text: fmtDM(buckets[mid]) });
      return out;
    }
    // L7: широкий диапазон — 0–2 промежуточных ММ.ГГГГ/ГГГГ
    var k = Math.floor(((xRight - xLeft) - 124 - 48) / 110);
    if (k < 0) k = 0; if (k > 2) k = 2;
    var usedXs = [xLeft, xRight];
    var usedTexts = {};
    for (var j = 1; j <= k; j++) {
      var i = Math.round((j * (n - 1)) / (k + 1));
      if (i <= 0 || i >= n - 1) continue;
      var xi = xPos(i);
      var txt = span >= 1461 ? fmtY(buckets[i]) : fmtMY(buckets[i]);
      // L8: дедупликация — ближе 40px к уже поставленной или такой же текст
      if (usedTexts[txt]) continue;
      var clash = usedXs.some(function (ux) { return Math.abs(ux - xi) < 40; });
      if (clash) continue;
      usedXs.push(xi); usedTexts[txt] = true;
      out.push({ x: xi, anchor: 'middle', text: txt });
    }
    return out;
  }

  /* ------------------------------------------------------------
     lineChart(opts)
       opts: { width, height, buckets:[даты], series:[{label, points:[], shares:[]}],
               yLabel:'count'|'share', colors:[...] }
     Возвращает DOM-элемент <svg>.
  ------------------------------------------------------------ */
  function lineChart(opts) {
    opts = opts || {};
    var W = opts.width || 760, H = opts.height || 260;
    var padL = 44, padR = 14, padT = 16, padB = 34;
    var buckets = Array.isArray(opts.buckets) ? opts.buckets : [];
    var series = Array.isArray(opts.series) ? opts.series.filter(function (s) { return s && Array.isArray(s.points); }) : [];
    var css = document.createElement('style');
    var svgNS = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('class', 'otk-chart');
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    svg.setAttribute('role', 'img');
    var colors = opts.colors || PALETTE;

    if (!buckets.length || !series.length) {
      var t = document.createElementNS(svgNS, 'text');
      t.setAttribute('x', W / 2); t.setAttribute('y', H / 2);
      t.setAttribute('text-anchor', 'middle'); t.setAttribute('style', axisStyle());
      t.textContent = 'нет данных за период';
      svg.appendChild(t);
      return svg;
    }

    var mode = opts.yLabel === 'share' ? 'shares' : 'points';
    var all = [];
    series.forEach(function (s) {
      (s[mode] || []).forEach(function (v) { if (v != null && isFinite(v)) all.push(v); });
    });
    var max = all.length ? Math.max.apply(null, all) : 0;
    var min = 0;
    if (mode === 'shares') min = Math.min(0, all.length ? Math.min.apply(null, all) : 0);
    if (max === min) max = min + 1;

    var stepY = niceStep(max - min, 5);
    var yMax = Math.ceil(max / stepY) * stepY;
    var yMin = mode === 'shares' ? 0 : 0;
    var n = buckets.length;
    var innerW = Math.max(1, W - padL - padR);
    var innerH = Math.max(1, H - padT - padB);
    function x(i) { return padL + (n <= 1 ? innerW / 2 : (i * innerW) / (n - 1)); }
    function y(v) {
      return padT + innerH - ((v - yMin) / Math.max(1e-9, yMax - yMin)) * innerH;
    }

    // сетка + подписи Y
    var ticks = Math.round((yMax - yMin) / stepY);
    for (var k = 0; k <= Math.max(ticks, 1); k++) {
      var v = yMin + k * stepY;
      if (v > yMax + 1e-9) break;
      var yy = y(v);
      var line = document.createElementNS(svgNS, 'line');
      line.setAttribute('x1', padL); line.setAttribute('x2', W - padR);
      line.setAttribute('y1', yy); line.setAttribute('y2', yy);
      line.setAttribute('stroke', 'currentColor'); line.setAttribute('opacity', 0.12);
      svg.appendChild(line);
      var lab = document.createElementNS(svgNS, 'text');
      lab.setAttribute('x', padL - 7); lab.setAttribute('y', yy + 3.5);
      lab.setAttribute('text-anchor', 'end'); lab.setAttribute('style', axisStyle());
      lab.textContent = mode === 'shares' ? fmtPct(v) : fmtNum(v);
      svg.appendChild(lab);
    }

    // подписи X: правила L0–L8 (крайние полные + адаптивные промежуточные)
    var ticksX = xTicks(buckets, padL, W - padR, x);
    ticksX.forEach(function (t) {
      var lx = document.createElementNS(svgNS, 'text');
      lx.setAttribute('x', t.x); lx.setAttribute('y', H - 10);
      lx.setAttribute('text-anchor', t.anchor); lx.setAttribute('style', axisStyle());
      lx.textContent = t.text;
      svg.appendChild(lx);
    });

    // серии
    series.forEach(function (s, si) {
      var pts = s[mode] || [];
      var color = colors[si % colors.length];
      var d = '';
      var started = false;
      for (var j = 0; j < n; j++) {
        var v = pts[j];
        if (v == null || !isFinite(v)) { started = false; continue; }
        d += (started ? ' L ' : ' M ') + x(j).toFixed(1) + ' ' + y(v).toFixed(1);
        started = true;
      }
      if (d) {
        var path = document.createElementNS(svgNS, 'path');
        path.setAttribute('d', d);
        path.setAttribute('fill', 'none');
        path.setAttribute('stroke', color);
        path.setAttribute('stroke-width', '2');
        path.setAttribute('stroke-linejoin', 'round');
        path.setAttribute('stroke-linecap', 'round');
        svg.appendChild(path);
      }
      // точки с <title>
      for (var j2 = 0; j2 < n; j2++) {
        var v2 = pts[j2];
        if (v2 == null || !isFinite(v2)) continue;
        var c = document.createElementNS(svgNS, 'circle');
        c.setAttribute('cx', x(j2).toFixed(1)); c.setAttribute('cy', y(v2).toFixed(1));
        c.setAttribute('r', '2.6'); c.setAttribute('fill', color);
        var title = document.createElementNS(svgNS, 'title');
        title.textContent = (s.label || 'серия') + ' · ' + (buckets[j2] || '') + ': ' +
          (mode === 'shares' ? fmtPct(v2) : fmtNum(v2));
        c.appendChild(title);
        svg.appendChild(c);
      }
    });

    return svg;
  }

  /* ------------------------------------------------------------
     groupedBars(opts)
       opts: { width, height, labels:[названия строк], groups:[{label, values:[]}],
               fmt:'count'|'pct' }
     Сгруппированные горизонтальные бары: строки = вопросы, группы = приложения.
  ------------------------------------------------------------ */
  function groupedBars(opts) {
    opts = opts || {};
    var W = opts.width || 780, H = opts.height || 300;
    var svgNS = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('class', 'otk-chart');
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    svg.setAttribute('role', 'img');

    var labels = (opts.labels || []).slice();
    var groups = (opts.groups || []).filter(function (g) { return g && Array.isArray(g.values); });
    if (!labels.length || !groups.length) {
      var t = document.createElementNS(svgNS, 'text');
      t.setAttribute('x', W / 2); t.setAttribute('y', H / 2);
      t.setAttribute('text-anchor', 'middle'); t.setAttribute('style', axisStyle());
      t.textContent = 'нет данных';
      svg.appendChild(t);
      return svg;
    }

    var barW = 13, gapIn = 3, rowH = groups.length * (barW + gapIn) + 12;
    var labelsColW = Math.min(320, Math.max(120, W * 0.36));
    var padB = 30, padT = 8, padL = 6;
    var chartW = Math.max(60, W - labelsColW - 60);
    H = Math.max(H, padT + labels.length * rowH + padB + 40);
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    var colors = opts.colors || PALETTE;
    var fmt = opts.fmt === 'pct' ? fmtPct : fmtNum;

    var max = 0;
    groups.forEach(function (g) {
      g.values.forEach(function (v) { if (v != null && isFinite(v) && v > max) max = v; });
    });
    if (!max) max = 1;
    var stepY = niceStep(max, 4);
    var yMax = Math.ceil(max / stepY) * stepY;

    // вертикальная сетка
    for (var v = 0; v <= yMax + 1e-9; v += stepY) {
      var xx = labelsColW + (v / yMax) * chartW;
      var gl = document.createElementNS(svgNS, 'line');
      gl.setAttribute('x1', xx); gl.setAttribute('x2', xx);
      gl.setAttribute('y1', padT); gl.setAttribute('y2', H - padB);
      gl.setAttribute('stroke', 'currentColor'); gl.setAttribute('opacity', 0.12);
      svg.appendChild(gl);
      var gt = document.createElementNS(svgNS, 'text');
      gt.setAttribute('x', xx); gt.setAttribute('y', H - padB + 14);
      gt.setAttribute('text-anchor', 'middle'); gt.setAttribute('style', axisStyle());
      gt.textContent = fmt(v);
      svg.appendChild(gt);
    }

    labels.forEach(function (label, ri) {
      var y0 = padT + ri * rowH + 4;
      var lt = document.createElementNS(svgNS, 'text');
      lt.setAttribute('x', padL); lt.setAttribute('y', y0 + groups.length * (barW + gapIn) / 2);
      lt.setAttribute('style', 'fill:currentColor;font-size:11px;font-weight:600');
      var clipped = String(label || '').length > 34 ? String(label).slice(0, 33) + '…' : String(label || '');
      lt.textContent = clipped;
      var title = document.createElementNS(svgNS, 'title');
      title.textContent = String(label || '');
      lt.appendChild(title);
      svg.appendChild(lt);
    });

    groups.forEach(function (g, gi) {
      var color = colors[gi % colors.length];
      g.values.forEach(function (v, ri) {
        if (ri >= labels.length) return;
        var w = (v == null || !isFinite(v)) ? 0 : (v / yMax) * chartW;
        var y0 = padT + ri * rowH + gi * (barW + gapIn);
        var r = document.createElementNS(svgNS, 'rect');
        r.setAttribute('x', labelsColW); r.setAttribute('y', y0.toFixed(1));
        r.setAttribute('width', Math.max(0, w).toFixed(1)); r.setAttribute('height', barW);
        r.setAttribute('rx', '3'); r.setAttribute('fill', color);
        r.setAttribute('opacity', '0.92');
        var title = document.createElementNS(svgNS, 'title');
        title.textContent = String(labels[ri] || '') + ' · ' + (g.label || '') + ': ' + fmt(num(v)) +
          (opts.rawFmts && opts.rawFmts[gi] && opts.rawFmts[gi][ri] ? ' (' + opts.rawFmts[gi][ri] + ')' : '');
        r.appendChild(title);
        svg.appendChild(r);
        if (v > 0) {
          var vt = document.createElementNS(svgNS, 'text');
          vt.setAttribute('x', (labelsColW + w + 5).toFixed(1));
          vt.setAttribute('y', (y0 + barW - 3).toFixed(1));
          vt.setAttribute('style', 'fill:currentColor;font-size:10px;opacity:.85');
          vt.textContent = fmt(num(v));
          vt.appendChild(title.cloneNode(true));
          svg.appendChild(vt);
        }
      });
    });

    return svg;
  }

  /* ------------------------------------------------------------
     histogram(opts) — вертикальные столбцы: { width, height, labels:[], values:[], color }
  ------------------------------------------------------------ */
  function histogram(opts) {
    opts = opts || {};
    var W = opts.width || 420, H = opts.height || 150;
    var svgNS = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('class', 'otk-chart');
    svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
    svg.setAttribute('role', 'img');
    var labels = opts.labels || [], values = opts.values || [];
    if (!labels.length) {
      var t = document.createElementNS(svgNS, 'text');
      t.setAttribute('x', W / 2); t.setAttribute('y', H / 2); t.setAttribute('text-anchor', 'middle');
      t.setAttribute('style', axisStyle()); t.textContent = 'нет данных';
      svg.appendChild(t); return svg;
    }
    var padB = 26, padT = 10, innerH = H - padB - padT;
    var cw = W / labels.length;
    var max = 0; values.forEach(function (v) { if (isFinite(v) && v > max) max = v; });
    if (!max) max = 1;
    values.forEach(function (v, i) {
      var h = (isFinite(v) ? v : 0) / max * innerH;
      var r = document.createElementNS(svgNS, 'rect');
      r.setAttribute('x', (i * cw + cw * 0.14).toFixed(1));
      r.setAttribute('y', (padT + innerH - h).toFixed(1));
      r.setAttribute('width', (cw * 0.72).toFixed(1)); r.setAttribute('height', h.toFixed(1));
      r.setAttribute('rx', '3'); r.setAttribute('fill', opts.color || '#7d7dff');
      var title = document.createElementNS(svgNS, 'title');
      title.textContent = String(labels[i]) + ': ' + fmtNum(isFinite(v) ? v : 0);
      r.appendChild(title);
      svg.appendChild(r);
      var lt = document.createElementNS(svgNS, 'text');
      lt.setAttribute('x', (i * cw + cw / 2).toFixed(1)); lt.setAttribute('y', H - 10);
      lt.setAttribute('text-anchor', 'middle'); lt.setAttribute('style', axisStyle());
      var s = String(labels[i] || ''); lt.textContent = s.length > 10 ? s.slice(0, 9) + '…' : s;
      svg.appendChild(lt);
    });
    return svg;
  }

  global.Dsvg = { lineChart: lineChart, groupedBars: groupedBars, histogram: histogram, esc: esc, xTicks: xTicks, fmtDate: fmtFull };
})(window);

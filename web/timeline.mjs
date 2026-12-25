const $ = (id) => document.getElementById(id);
const tracks = ['primary', 'backup', 'output'];
export const pad = (n) => String(n).padStart(2, '0');
export function stamp(seconds) {
  const ms = Math.round(1000 * seconds);
  return (
    pad(Math.floor(ms / 60000)) +
    ':' +
    pad(Math.floor(ms / 1000) % 60) +
    '.' +
    String(ms % 1000).padStart(3, '0')
  );
}

function niceInterval(total, columns) {
  const target = total / columns;
  const unit = 10 ** Math.floor(Math.log10(target));
  return unit * ([1, 2, 5, 10].find((x) => x * unit >= target) || 10);
}

// Draw the audio once per zoom or edit. The moving playhead is a separate layer.
export function timeline({ seek, audition, select }) {
  const chart = $('chart'),
    canvas = $('wave'),
    ctx = canvas.getContext('2d');
  const slider = $('seek'),
    pan = $('pan');
  let session,
    tools,
    envelopes,
    mode = 'output',
    position = 0,
    start = 0,
    zoom = 1,
    duration = 0,
    drag = false,
    gesture,
    zoomFrame,
    targetZoom = 1;
  const motion = matchMedia('(prefers-reduced-motion: no-preference)');
  const hover = $('hover-time');
  const markerLayer = $('markers');
  const visible = new Map();
  const span = () => duration / zoom;
  const clamp = (value, max) => Math.min(Math.max(0, value), max);
  const relative = (t) => (t - start) / span();
  const limit = () => Math.max(1, Math.min(1024, duration / 0.6));

  let range;
  const selection = $('selection');
  function showRange() {
    selection.hidden = !range;
    if (!range) return;
    selection.style.left = 100 * relative(range.start) + '%';
    selection.style.width = (100 * (range.end - range.start)) / span() + '%';
  }
  function draw() {
    if (!session || !chart.clientWidth) return;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = chart.clientWidth,
      h = chart.clientHeight;
    const ruler = document.querySelector('.ruler-label').offsetHeight;
    const lane = (h - ruler) / 3;
    canvas.width = w * dpr;
    canvas.height = h * dpr;
    ctx.scale(dpr, dpr);
    ctx.fillStyle = '#19191e';
    ctx.fillRect(0, 0, w, ruler);
    ctx.fillStyle = '#1b1925';
    ctx.fillRect(0, ruler + tracks.indexOf(mode) * lane, w, lane);
    ctx.fillStyle = '#2a2931';
    for (let i = 0; i < 3; i++) ctx.fillRect(0, Math.round(ruler + i * lane), w, 1);

    const tick = niceInterval(span(), w / (span() < 9 ? 64 : 58));
    ctx.font = '500 ' + (w < 500 ? '10' : '11') + 'px Plex,monospace';
    ctx.textBaseline = 'middle';
    for (let n = Math.ceil((start * 4) / tick); (n * tick) / 4 <= start + span(); n++) {
      const t = (n * tick) / 4,
        x = Math.floor(w * relative(t));
      ctx.fillStyle = '#41414c';
      ctx.fillRect(x, ruler - (n % 4 === 0 ? 8 : 4), 1, 8);
      if (n % 4 === 0) {
        const label = stamp(t).slice(0, tick >= 1 ? 5 : tick >= 0.1 ? 7 : 8);
        ctx.fillStyle = '#a4a3b2';
        if (x + ctx.measureText(label).width + 6 < w) ctx.fillText(label, x + 6, ruler / 2 - 2);
        ctx.fillStyle = '#ffffff0b';
        ctx.fillRect(x, ruler, 1, h - ruler);
      }
    }
    const px = session.analysis.gaps
      .map((g, i) => ({
        a: relative(g.start) * w,
        b: relative(g.end) * w,
        i,
        on: session.enabled[i],
      }))
      .filter((g) => g.a < w && g.b > 0);
    const markers = new Set();
    let last = -25;
    for (const g of px) {
      ctx.fillStyle = '#fc98581a';
      ctx.fillRect(g.a, ruler + 1, g.b - g.a, lane - 1);
      if (g.on) {
        ctx.fillStyle = '#ffa6650a';
        ctx.fillRect(g.a, ruler + lane, g.b - g.a, lane);
        ctx.fillStyle = '#ffa66518';
        ctx.fillRect(g.a, ruler + 2 * lane, g.b - g.a, lane);
      }
      ctx.beginPath();
      for (const x of [g.a, g.b]) {
        ctx.moveTo(x, ruler + 1);
        ctx.lineTo(x, h);
      }
      ctx.strokeStyle = '#f7a36488';
      ctx.setLineDash([3, 4]);
      ctx.stroke();
      ctx.setLineDash([]);
      const x = Math.max(13, Math.min(w - 13, (g.a + g.b) / 2));
      if (x - last > 24) {
        markers.add(g.i);
        let node = visible.get(g.i);
        if (!node) {
          node = document.createElement('button');
          node.dataset.preview = g.i;
          node.textContent = pad(g.i + 1);
          node.setAttribute('aria-label', 'Preview gap ' + (g.i + 1));
          visible.set(g.i, node);
          markerLayer.append(node);
        }
        node.style.left = x + 'px';
        node.classList.toggle('omitted', !g.on);
        last = x;
      }
    }
    for (const [i, node] of visible) {
      if (!markers.has(i)) {
        node.remove();
        visible.delete(i);
      }
    }

    tracks.forEach((track, i) => {
      const { peaks, stride } = envelopes[track];
      const mid = ruler + (i + 0.5) * lane;
      const density = (span() * session.rate) / w;
      const color = ['#ac96fa', '#79b8f4', '#b39afa'][i];
      const step = w > 550 ? 2 : 1.5;
      // Preserve short transients at low zoom, and read individual samples
      // when magnifying past the resolution of the reduced peaks.
      let patch = 0;
      for (let x = 0; x < w; x += step) {
        const first = start * session.rate + x * density,
          last = first + step * density;
        let low = 0,
          high = 0;
        if (density * step < stride) {
          for (let k = Math.floor(first); k < Math.min(last, session[track].length); k++) {
            const v = session[track][k];
            low = Math.min(low, v);
            high = Math.max(high, v);
          }
        } else {
          const end = Math.min(peaks.length, 2 * Math.ceil(last / stride));
          for (let k = 2 * Math.floor(first / stride); k < end; k += 2) {
            low = Math.min(low, peaks[k]);
            high = Math.max(high, peaks[k + 1]);
          }
        }
        while (patch < px.length && x > px[patch].b) patch++;
        const g = px[patch],
          inside = g && x >= g.a;
        ctx.fillStyle = inside && i === 2 && g.on ? '#ffad73' : color;
        const scale = (v) => Math.min(0.405, Math.pow(Math.abs(v), 0.61) * 0.53) * lane;
        const top = scale(high),
          bottom = scale(low);
        ctx.fillRect(x, mid - top - 0.55, Math.max(1, step - 0.35), top + bottom + 1.1);
      }
    });
    $('in').disabled = zoom >= limit();
    $('out').disabled = zoom <= 1;
    $('fit').disabled = zoom <= 1;
    $('scroll').hidden = zoom <= 1;
    if (zoom > 1) {
      pan.value = (1000 * start) / (duration - span());
      pan.style.setProperty('--thumb', Math.max(26, w / zoom) + 'px');
    }
    showRange();
    showCursor();
  }
  function showCursor() {
    const x = relative(position);
    $('cursor').style.transform = 'translateX(' + x * (chart.clientWidth - 1) + 'px)';
    $('heard').style.transform = 'scaleX(' + clamp(x, 1) + ')';
    for (const [i, node] of visible) {
      const gap = session.analysis.gaps[i];
      node.classList.toggle('current', position >= gap.start && position < gap.end);
    }
    slider.value = position;
    slider.setAttribute('aria-valuetext', stamp(position));
    $('now').textContent = stamp(position);
  }
  function moved(t, follow = true) {
    position = t;
    if (follow && !drag && zoom > 1 && (relative(t) < 0 || relative(t) > 1)) {
      start = clamp(t - span() * 0.13, duration - span());
      draw();
    } else showCursor();
  }
  function stopZoom() {
    cancelAnimationFrame(zoomFrame);
    targetZoom = zoom;
  }
  function magnify(value) {
    cancelAnimationFrame(zoomFrame);
    targetZoom = Math.min(limit(), Math.max(1, value));
    const from = zoom,
      anchor = position,
      frac = clamp(relative(anchor), 1);
    const began = performance.now();
    function step(now) {
      const p = motion.matches ? clamp((now - began) / 210, 1) : 1;
      zoom = from + (targetZoom - from) * (1 - (1 - p) ** 3);
      if (p >= 1) zoom = targetZoom;
      start = clamp(anchor - frac * span(), duration - span());
      draw();
      if (p < 1) zoomFrame = requestAnimationFrame(step);
    }
    step(began);
  }
  $('in').onclick = () => magnify(targetZoom * 2);
  $('out').onclick = () => magnify(targetZoom / 2);
  $('fit').onclick = () => magnify(1);
  pan.oninput = () => {
    stopZoom();
    start = (pan.value / 1000) * (duration - span());
    draw();
  };
  $('markers').onclick = (e) => {
    const b = e.target.closest('button');
    if (b) audition(Number(b.dataset.preview));
  };
  function pointerTime(e) {
    const rect = chart.getBoundingClientRect();
    const x = clamp(e.clientX - rect.left, rect.width);
    return { x, t: start + (x / rect.width) * span() };
  }
  // A touch scroll beginning over the waveform must leave playback alone.
  // Touch gestures seek on horizontal intent or a tap. The range also
  // exposes keyboard and assistive technology controls.
  slider.onpointerdown = (e) => {
    if (e.button !== 0 || !e.isPrimary) return;
    e.preventDefault();
    stopZoom();
    gesture = { x: e.clientX, y: e.clientY, id: e.pointerId, t: pointerTime(e).t };
    if (range) {
      slider.setPointerCapture(e.pointerId);
      return;
    }
    slider.setPointerCapture(e.pointerId);
    drag = e.pointerType !== 'touch';
    if (drag) {
      slider.focus({ preventScroll: true });
      seek(pointerTime(e).t);
    }
  };
  slider.onpointermove = (e) => {
    const { x, t } = pointerTime(e);
    if (e.pointerType === 'mouse') {
      hover.hidden = false;
      hover.style.left = Math.min(chart.clientWidth - 40, Math.max(40, x)) + 'px';
      hover.textContent = stamp(t);
    }
    if (gesture?.id !== e.pointerId) return;
    if (!drag) {
      const dx = Math.abs(e.clientX - gesture.x),
        dy = Math.abs(e.clientY - gesture.y);
      if (Math.max(dx, dy) < 7) return;
      if (dy >= dx) {
        gesture = null;
        return;
      }
      drag = true;
    }
    if (range) select(gesture.t, t);
    else seek(t);
  };
  slider.onpointerup = (e) => {
    if (gesture?.id === e.pointerId && !drag) seek(pointerTime(e).t);
    gesture = null;
    drag = false;
  };
  slider.onpointerleave = () => {
    hover.hidden = true;
  };
  slider.onpointercancel = slider.onlostpointercapture = () => {
    drag = false;
    gesture = null;
    hover.hidden = true;
  };
  slider.oninput = () => {
    if (!gesture) seek(Number(slider.value));
  };
  slider.onkeydown = (e) => {
    if (['ArrowLeft', 'ArrowRight', 'ArrowDown', 'ArrowUp'].includes(e.key)) {
      e.preventDefault();
      seek(
        position + (['ArrowDown', 'ArrowLeft'].includes(e.key) ? -1 : 1) * (e.shiftKey ? 1 : 0.1),
      );
    }
  };
  for (const handle of selection.children) {
    const edge = handle.dataset.edge;
    handle.onpointerdown = (e) => {
      if (e.button !== 0 || !e.isPrimary) return;
      stopZoom();
      e.preventDefault();
      handle.setPointerCapture(e.pointerId);
    };
    handle.onpointermove = (e) => {
      if (!range || !handle.hasPointerCapture(e.pointerId)) return;
      const t = pointerTime(e).t;
      if (edge === 'start') select(Math.min(t, range.end - 0.001), range.end);
      else select(range.start, Math.max(t, range.start + 0.001));
    };
  }
  new ResizeObserver(draw).observe(chart);
  document.fonts.ready.then(draw);
  return {
    load(s, pcm) {
      session = s;
      tools = pcm;
      duration = s.primary.length / s.rate;
      start = 0;
      position = 0;
      zoom = 1;
      stopZoom();
      mode = 'output';
      slider.max = duration;
      $('duration').textContent = stamp(duration);
      envelopes = Object.fromEntries(tracks.map((k) => [k, tools.envelope(s[k])]));
      draw();
    },
    selection(bounds, center = false) {
      range = bounds;
      if (bounds && center && zoom > 1) {
        stopZoom();
        zoom = targetZoom = Math.min(
          zoom,
          duration / Math.min(duration, (bounds.end - bounds.start) * 1.5),
        );
        start = clamp((bounds.start + bounds.end - span()) / 2, duration - span());
        draw();
      } else showRange();
    },
    moved,
    listen(k) {
      mode = k;
      draw();
    },
    refresh() {
      envelopes.output = tools.envelope(session.output);
      draw();
    },
  };
}

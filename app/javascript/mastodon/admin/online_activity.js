// All four charts share the same minute index. An absent row breaks the line.
function draw(plot, values, format) {
  const top = Math.max(1, ...values.filter(Number.isFinite));
  const axis = document.createElement('div');
  axis.className = 'online-activity__axis';
  axis.textContent = format.format(top);
  plot.appendChild(axis);

  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', `0 0 ${values.length - 1} 100`);
  svg.setAttribute('preserveAspectRatio', 'none');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  const commands = [];
  values.forEach((value, i) => {
    const y = (100 - value * 100 / top).toFixed(2);
    // A round line cap gives isolated minutes a visible point.
    commands.push(values[i - 1] === undefined ? `M${i} ${y}h0` : `L${i} ${y}`);
  });
  path.setAttribute('d', commands.join(' '));
  path.setAttribute('vector-effect', 'non-scaling-stroke');
  svg.appendChild(path);
  plot.appendChild(svg);

  const cursor = document.createElement('div');
  cursor.className = 'online-activity__cursor';
  const point = document.createElement('span');
  cursor.appendChild(point);
  plot.appendChild(cursor);

  return index => {
    cursor.style.left = `${index * 100 / (values.length - 1)}%`;
    point.hidden = values[index] === undefined;
    if (!point.hidden) point.style.bottom = `${values[index] * 100 / top}%`;
  };
}

export function initializeOnlineActivity(root) {
  const slider = root?.querySelector('input[type="range"]');
  if (!root) return;

  const start = Number(root.dataset.start);
  const size = Number(root.dataset.size);
  const language = document.documentElement.lang || undefined;
  const format = new Intl.NumberFormat(language);
  const date = new Intl.DateTimeFormat(language, {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const time = index => date.format((start + index) * 60000);
  const ticks = root.querySelectorAll('time');
  ticks[0].textContent = time(0);
  ticks[1].textContent = time(size - 1);
  if (!slider) return;

  const rows = JSON.parse(root.dataset.rows);
  const selected = root.querySelector('[data-selected-time]');
  const renderers = Array.from(root.querySelectorAll('.online-activity__card'), (card, column) => {
    const values = new Array(size);
    rows.forEach(row => {
      values[row[0] - start] = row[column + 1];
    });
    const plot = card.querySelector('.online-activity__plot');
    const label = card.querySelector('span').textContent;
    const counter = card.querySelector('strong');
    const move = draw(plot, values, format);

    const select = event => {
      const rect = plot.getBoundingClientRect();
      if (rect.width <= 0) return;
      slider.value = Math.round((event.clientX - rect.left) / rect.width * (size - 1));
      render();
    };

    plot.addEventListener('pointerdown', select);
    plot.addEventListener('pointermove', event => {
      if (event.pointerType === 'mouse') select(event);
    });

    return index => {
      move(index);
      counter.textContent = values[index] === undefined ? root.dataset.missing : format.format(values[index]);
      return `${label} ${counter.textContent}`;
    };
  });

  function render() {
    const index = Number(slider.value);
    selected.textContent = time(index);
    slider.setAttribute('aria-valuetext', [time(index), ...renderers.map(update => update(index))].join(', '));
  }

  slider.hidden = false;
  slider.addEventListener('input', render);
  render();
}

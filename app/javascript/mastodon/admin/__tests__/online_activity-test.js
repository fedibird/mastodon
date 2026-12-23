import { initializeOnlineActivity } from '../online_activity';

const mount = () => {
  document.body.innerHTML = `
    <section data-size="4" data-start="100" data-missing="Gap">
      <time></time><strong data-selected-time></strong><time></time>
      <input type="range" min="0" max="3" value="3" hidden />
      ${['Streaming', 'API', 'Reading', 'Interaction'].map(label => `
        <div class="online-activity__card">
          <span>${label}</span><strong></strong><div class="online-activity__plot"></div>
        </div>
      `).join('')}
    </section>`;
  const root = document.querySelector('section');
  root.dataset.rows = JSON.stringify([[100, 1, 2, 0, 3], [102, 5, 9, 0, 1], [103, 1, 0, 0, 3]]);
  initializeOnlineActivity(root);
  return root;
};

describe('online activity', () => {
  it('splits paths at gaps and renders real zeros', () => {
    const root = mount();
    expect(root.querySelectorAll('svg')).toHaveLength(4);
    expect(root.querySelector('path').getAttribute('d').match(/M/g)).toHaveLength(2);
    expect(root.querySelector('input').getAttribute('aria-valuetext')).toContain('Reading 0');
    expect(root.innerHTML).not.toContain('NaN');
  });

  it('updates all four values and the selected minute from one accessible control', () => {
    const root = mount();
    const slider = root.querySelector('input');
    slider.value = 1;
    slider.dispatchEvent(new Event('input'));
    expect(slider.getAttribute('aria-valuetext').match(/Gap/g)).toHaveLength(4);
    expect(root.querySelectorAll('.online-activity__cursor span[hidden]')).toHaveLength(4);

    const plot = root.querySelector('.online-activity__plot');
    plot.getBoundingClientRect = () => ({ left: 20, width: 300 });
    plot.dispatchEvent(new MouseEvent('pointerdown', { clientX: 220 }));
    expect(slider.getAttribute('aria-valuetext')).toContain('Streaming 5, API 9, Reading 0, Interaction 1');
    expect(root.querySelectorAll('.online-activity__cursor span[hidden]')).toHaveLength(0);
  });

  it('tolerates disabled collection and empty periods', () => {
    initializeOnlineActivity(null);
    document.body.innerHTML = '<section data-start="100" data-size="60"><time></time><time></time></section>';
    initializeOnlineActivity(document.querySelector('section'));
    expect(document.querySelector('time').textContent).not.toBe('');
  });
});

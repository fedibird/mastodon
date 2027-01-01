// A scroll event is not guaranteed when the first page fits. Only advance
// on a new post cursor, one request at a time, with a bounded initial fill.
export default class MediaPrefetch {

  remaining = 3;
  last = null;

  reset = () => {
    this.remaining = 3;
  };

  strip = () => {
    const strip = this.node?.querySelector('.fullscreen-gallery[data-preview-active] > .fullscreen-gallery__groups');
    return strip && window.getComputedStyle(strip).overflowX === 'auto' ? strip : null;
  };

  stripNearEnd = strip => strip.scrollWidth - Math.abs(strip.scrollLeft) < strip.clientWidth * 1.9;

  onStripScroll = event => {
    const strip = this.strip();
    if (strip && event.target === strip && this.stripNearEnd(strip)) this.onCheck?.();
  };

  attach (node, check) {
    if (this.node === node) return;
    this.detach();
    this.node = node;
    if (!node) return;

    this.onCheck = check;
    node.addEventListener('scroll', this.onStripScroll, { capture: true, passive: true });
    node.addEventListener('wheel', this.reset, { passive: true });
    node.addEventListener('touchmove', this.reset, { passive: true });
    node.addEventListener('keydown', this.reset);
    node.addEventListener('pointerdown', this.reset);
    if (typeof ResizeObserver !== 'undefined') {
      this.observer = new ResizeObserver(check);
      this.observer.observe(node);
    }
  }

  detach () {
    if (this.node) {
      this.node.removeEventListener('scroll', this.onStripScroll, true);
      this.node.removeEventListener('wheel', this.reset);
      this.node.removeEventListener('touchmove', this.reset);
      this.node.removeEventListener('keydown', this.reset);
      this.node.removeEventListener('pointerdown', this.reset);
    }
    this.observer?.disconnect();
    this.node = null;
    this.onCheck = null;
  }

  check ({ cursor, hasMore, loading, blocked, load, nearEnd }) {
    const node = this.node;
    if (!node || !node.clientHeight || !cursor || loading || !hasMore || blocked || !load ||
        this.remaining === 0 || this.last === cursor || node.closest('[inert]')) return;

    const strip = this.strip();
    if (nearEnd || (strip ? this.stripNearEnd(strip) : node.scrollHeight - node.scrollTop < node.clientHeight * 1.9)) {
      this.last = cursor;
      this.remaining--;
      load();
    }
  }

}

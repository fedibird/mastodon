// A scroll event is not guaranteed when the first page fits. Only advance
// on a new post cursor, one request at a time, with a bounded initial fill.
export default class MediaPrefetch {

  remaining = 3;
  last = null;

  reset = () => {
    this.remaining = 3;
  };

  attach (node, check) {
    if (this.node === node) return;
    this.detach();
    this.node = node;
    if (!node) return;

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
      this.node.removeEventListener('wheel', this.reset);
      this.node.removeEventListener('touchmove', this.reset);
      this.node.removeEventListener('keydown', this.reset);
      this.node.removeEventListener('pointerdown', this.reset);
    }
    this.observer?.disconnect();
    this.node = null;
  }

  check ({ cursor, hasMore, loading, blocked, load, nearEnd }) {
    const node = this.node;
    if (!node || !node.clientHeight || !cursor || loading || !hasMore || blocked || !load ||
        this.remaining === 0 || this.last === cursor || node.closest('[inert]')) return;

    if (nearEnd || node.scrollHeight - node.scrollTop < node.clientHeight * 1.9) {
      this.last = cursor;
      this.remaining--;
      load();
    }
  }

}

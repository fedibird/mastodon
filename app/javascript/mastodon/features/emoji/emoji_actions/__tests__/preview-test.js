import { buildEmojiActionsPreview, positionEmojiActionsPreview } from '../preview';

describe('emoji actions preview', () => {
  it('places optional name and shortcode underneath a custom image', () => {
    const reference = { kind: 'custom', scope: 'local', custom_emoji_id: '42', shortcode: 'wide' };
    expect(buildEmojiActionsPreview(reference, {
      reference,
      detail: { emoji: { shortcode: 'wide', static_url: '/wide.png', alternate_name: 'Long wide emoji' } },
    }, null)).toEqual({
      native: null, imageSrc: '/wide.png', name: 'Long wide emoji', shortcode: ':wide:',
    });

    const remote = { kind: 'custom', scope: 'remote', domain: 'other.example', shortcode: 'wide' };
    expect(buildEmojiActionsPreview(remote, { detail: { emoji: { url: '/remote.png' } } }, null).shortcode).toBe(':wide@other.example:');
  });

  it('renders unicode and omits unknown shortcode rather than inventing one', () => {
    const preview = buildEmojiActionsPreview({ kind: 'unicode', native: '😀' }, {
      detail: { label: 'にっこり', image: { src: '/smile.svg' } },
    }, null);
    expect(preview.imageSrc).toBe('/smile.svg');
    expect(preview.name).toBe('にっこり');
    expect(preview.shortcode === null || /^:.+:$/.test(preview.shortcode)).toBe(true);
  });

  it('uses only an existing rendered image if an uncached remote reference cannot resolve', () => {
    const reference = { kind: 'custom', scope: 'remote', domain: 'remote.example', shortcode: 'unknown' };
    expect(buildEmojiActionsPreview(reference, { detail: { state: 'unfetched' } }, null)).toBeNull();
  });

  it('never shifts menu item coordinates when there is room above', () => {
    const menu = { left: 100, right: 300, top: 340, bottom: 620, width: 200, height: 280 };
    expect(positionEmojiActionsPreview(menu, { width: 300, height: 220 }, { width: 900, height: 800 })).toEqual({
      left: -50, top: -228,
    });
  });

  it('chooses a side near the top edge, and a space above at the bottom edge', () => {
    const top = { left: 16, right: 220, top: 12, bottom: 370, width: 204, height: 358 };
    expect(positionEmojiActionsPreview(top, { width: 300, height: 220 }, { width: 900, height: 800 })).toEqual({
      left: 212, top: 0,
    });
    const bottom = { left: 16, right: 220, top: 420, bottom: 778, width: 204, height: 358 };
    expect(positionEmojiActionsPreview(bottom, { width: 300, height: 220 }, { width: 900, height: 800 }).top).toBe(-228);
  });

  it('fits a wide preview or long metadata below the menu within the viewport', () => {
    const menu = { left: 8, right: 200, top: 50, bottom: 320, width: 192, height: 270 };
    const viewport = { width: 320, height: 650 };
    expect(positionEmojiActionsPreview(menu, { width: 400, height: 170 }, viewport)).toEqual({
      left: 0, top: 278, width: 304, height: 170,
    });
    expect(positionEmojiActionsPreview(menu, { width: 280, height: 700 }, viewport)).toEqual({
      left: 0, top: 278, width: 280, height: 314,
    });
  });

  it('uses the larger gap on a narrow screen and leaves actions unobstructed', () => {
    const menu = { left: 10, right: 280, top: 80, bottom: 510, width: 270, height: 430 };
    expect(positionEmojiActionsPreview(menu, { width: 300, height: 220 }, { width: 320, height: 560 })).toEqual({
      left: -2, top: -72, width: 300, height: 64,
    });
  });

  it('keeps a compact preview clear of the pressed emoji when space permits', () => {
    const menu = { left: 10, right: 280, top: 150, bottom: 530, width: 270, height: 380 };
    const anchor = { left: 120, right: 144, top: 120, bottom: 144, width: 24, height: 24 };
    const preview = { width: 300, height: 220 };
    const viewport = { width: 320, height: 560 };
    expect(positionEmojiActionsPreview(menu, preview, viewport, anchor)).toEqual({
      left: -2, top: -142, width: 300, height: 104,
    });

    // No clear position exists. Do not regress to hiding the preview.
    expect(positionEmojiActionsPreview(menu, preview, viewport, { ...anchor, top: 60, height: 84 })).toEqual({
      left: -2, top: -142, width: 300, height: 134,
    });
  });

  it('uses the wider side in landscape and requests a shorter list only as a last resort', () => {
    const menu = { left: 130, right: 350, top: 15, bottom: 305, width: 220, height: 290 };
    const preview = { width: 304, height: 220 };
    expect(positionEmojiActionsPreview(menu, preview, { width: 520, height: 320 })).toEqual({
      left: 228, top: 0, width: 154, height: 220,
    });
    expect(positionEmojiActionsPreview({ ...menu, left: 30, right: 250 }, preview, { width: 320, height: 320 })).toBeNull();
  });
});

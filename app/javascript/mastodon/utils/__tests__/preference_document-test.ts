import { acceptedPublicValue, acceptedTranslationPreferences, preferenceDocument } from '../preference_document';

const isBoolean = (value: unknown): value is boolean => typeof value === 'boolean';
const isLanguage = (value: unknown): value is string | null => value === null || typeof value === 'string';

describe('preference document boundary', () => {
  it('requires own version and preferences fields, but preserves unfamiliar keys and versions', () => {
    const preferences = { 'user.future': { public_value: [1, 2] } };
    const body = { version: 2, preferences };

    expect(preferenceDocument(Object.create(body))).toBeNull();
    expect(preferenceDocument({ version: 1, preferences: [] })).toBeNull();
    expect(preferenceDocument({ ...body, revision: '123' })).toEqual(body);
    expect(preferenceDocument(body)?.preferences).toBe(preferences);
  });

  it('keeps false, null and missing distinct without falling back to configured values', () => {
    const document = preferenceDocument({
      version: 1,
      preferences: {
        'user.default_sensitive': { public_valid: true, configured: true, public_value: false },
        'user.preferred_posting_language': { public_valid: true, configured: 'ja', public_value: null },
        'user.reduce_motion': { public_valid: false, configured: true, public_value: false },
      },
    });

    const sensitive: boolean | undefined = acceptedPublicValue(document, 'user.default_sensitive', isBoolean);
    const language: string | null | undefined = acceptedPublicValue(document, 'user.preferred_posting_language', isLanguage);

    expect(sensitive).toBe(false);
    expect(language).toBeNull();
    expect(acceptedPublicValue(document, 'user.reduce_motion', isBoolean)).toBeUndefined();
    expect(acceptedPublicValue(document, 'user.auto_play_avatar', isBoolean)).toBeUndefined();
  });

  it('applies valid translation keys independently of malformed or mismatched entries', () => {
    const document = preferenceDocument({
      version: 1,
      preferences: {
        'user.show_translation_bar': { key: 'user.other', public_valid: true, public_value: 'never' },
        'user.new_features_policy': { public_valid: true, public_value: 'tester' },
        'user.translation_preferred_mode': { public_valid: true, public_value: ['translated'] },
      },
    });

    expect(acceptedTranslationPreferences(document)).toEqual({ visibility: 'always', preferredMode: null });
  });
});

// GET validates the envelope only. Unknown versions and individual entries
// survive a round trip through Redux; each consumer checks its public values.
export interface PreferenceDocument {
  readonly version: unknown;
  readonly preferences: Readonly<Record<string, unknown>>;
}

export const isPreferenceObject = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
);

export const preferenceDocument = (data: unknown): PreferenceDocument | null => {
  if (!isPreferenceObject(data)) {
    return null;
  }

  if (!Object.prototype.hasOwnProperty.call(data, 'version') || !Object.prototype.hasOwnProperty.call(data, 'preferences')) {
    return null;
  }

  const preferences = data.preferences;

  if (!isPreferenceObject(preferences)) {
    return null;
  }

  return {
    version: data.version,
    preferences,
  };
};

// Public values from an accepted preference document.
// `configured` is never applied. A missing or invalid key is skipped so the
// other keys can still apply. `undefined` means "do not touch this key";
// `null` is a real public value for the derived posting language.

type TranslationVisibility = 'always' | 'target' | 'never';
type TranslationMode = 'translated' | 'bilingual' | 'both';
type FeaturePolicy = 'conservative' | 'default' | 'tester';

const isTranslationVisibility = (value: unknown): value is TranslationVisibility => (
  value === 'always' || value === 'target' || value === 'never'
);

const isTranslationMode = (value: unknown): value is TranslationMode => (
  value === 'translated' || value === 'bilingual' || value === 'both'
);

const isFeaturePolicy = (value: unknown): value is FeaturePolicy => (
  value === 'conservative' || value === 'default' || value === 'tester'
);

const preferenceEntry = (document: unknown, key: string) => {
  if (!isPreferenceObject(document)) {
    return null;
  }

  const preferences = document.preferences;

  if (!isPreferenceObject(preferences)) {
    return null;
  }

  const entry = preferences[key];

  if (!isPreferenceObject(entry) || entry.public_valid !== true) {
    return null;
  }

  if (entry.key !== undefined && entry.key !== key) {
    return null;
  }

  return entry;
};

export const acceptedPublicValue = <T>(
  document: unknown,
  key: string,
  accept: (value: unknown) => value is T,
): T | undefined => {
  const entry = preferenceEntry(document, key);

  if (!entry) {
    return undefined;
  }

  const value = entry.public_value;
  return accept(value) ? value : undefined;
};

// Ruby TranslationPreferences.default_visibility. Used only when the bar's
// own public value cannot be applied. An explicit public bar value wins.
export const defaultTranslationBarVisibility = (policy: FeaturePolicy): TranslationVisibility | null => {
  if (policy === 'conservative') {
    return 'never';
  }

  if (policy === 'tester') {
    return 'always';
  }

  if (policy === 'default') {
    return 'target';
  }

  return null;
};

export const acceptedTranslationPreferences = (document: PreferenceDocument | null) => {
  if (!document) {
    return { visibility: null, preferredMode: null };
  }

  const bar = acceptedPublicValue(document, 'user.show_translation_bar', isTranslationVisibility);
  const policy = acceptedPublicValue(document, 'user.new_features_policy', isFeaturePolicy);
  let visibility: TranslationVisibility | null = null;

  if (bar !== undefined) {
    visibility = bar;
  } else if (policy !== undefined) {
    visibility = defaultTranslationBarVisibility(policy);
  }

  const preferredMode = acceptedPublicValue(document, 'user.translation_preferred_mode', isTranslationMode);

  return {
    visibility,
    preferredMode: preferredMode === undefined ? null : preferredMode,
  };
};

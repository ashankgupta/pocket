// Settings are kept in localStorage on this device only. They are never sent anywhere.
const PREFIX = 'pocket-pref-';

export function getPref<T extends string | number>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(PREFIX + key);
    if (raw === null) return fallback;
    if (typeof fallback === 'number') {
      const value = Number(raw);
      return Number.isFinite(value) ? (value as T) : fallback;
    }
    return raw as T;
  } catch {
    return fallback;
  }
}

export function setPref(key: string, value: string | number): void {
  try {
    localStorage.setItem(PREFIX + key, String(value));
  } catch {
    // Private browsing or a full storage quota: settings just won't persist.
  }
}

/** Mark the chip matching a remembered value as active. */
export function markChip(selector: string, attribute: string, value: string | number): void {
  document.querySelectorAll<HTMLElement>(selector).forEach((chip) => {
    chip.classList.toggle('is-active', chip.dataset[attribute] === String(value));
  });
}

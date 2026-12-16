export interface PassportPreset {
  id: string;
  label: string;
  /** Pixel dimensions at 300 DPI, which is what most form portals expect. */
  width: number;
  height: number;
  /** Physical size used for the printable sheet. */
  mmWidth: number;
  mmHeight: number;
  columns: number;
  rows: number;
}

export const PASSPORT_PRESETS: PassportPreset[] = [
  {
    id: 'us',
    label: 'US passport · 2×2 in',
    width: 600,
    height: 600,
    mmWidth: 51,
    mmHeight: 51,
    columns: 2,
    rows: 2,
  },
  {
    id: 'schengen',
    label: 'Schengen / UK / India · 35×45 mm',
    width: 413,
    height: 531,
    mmWidth: 35,
    mmHeight: 45,
    columns: 2,
    rows: 3,
  },
  {
    id: 'visa',
    label: 'Visa photo · 50×50 mm',
    width: 591,
    height: 591,
    mmWidth: 50,
    mmHeight: 50,
    columns: 2,
    rows: 2,
  },
];

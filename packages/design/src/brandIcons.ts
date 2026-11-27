// The Embassys icon set: line icons on a 24px grid with a 1.8px rounded stroke,
// drawn from the product's own world (the embassy pavilion and its pennant, the
// visa and passport, the charter for documents, agents, the sea) rather than generic symbols. The web draws
// them with <Icon>; ios/scripts/sync_assets.py exports each one as a template
// SVG for the native sidebar and tiles, so both apps share one drawing.
// Keep each entry on one line: the exporter reads them with a regular expression.
export const BRAND_ICONS: Record<string, string> = {
  inbox: '<path d="M6.2 5.5h11.6l2.7 8.2V18a1.5 1.5 0 0 1-1.5 1.5h-14A1.5 1.5 0 0 1 3.5 18v-4.3z"/><path d="M3.8 13.7h4.1c.7 1.6 2.2 2.6 4.1 2.6s3.4-1 4.1-2.6h4.1"/>',
  pavilion: '<path d="M4 10.4 12 6.2l8 4.2"/><path d="M5.5 10.4h13"/><path d="M7.6 10.4v7M12 10.4v7M16.4 10.4v7"/><path d="M3.8 19.6h16.4"/><path d="M12 6.2V2.6"/><path d="M12 2.8h3.4l-1 1.2 1 1.2H12"/>',
  visa: '<rect x="3" y="5.5" width="18" height="13" rx="2.5"/><rect x="6" y="8.6" width="4.6" height="5.6" rx="1.2"/><path d="M13.4 9.6h4.6M13.4 12.4h4.6M6 15.9h12"/>',
  passport: '<rect x="5.5" y="3" width="13" height="18" rx="2.5"/><circle cx="12" cy="10.2" r="3.4"/><path d="M8.6 10.2h6.8"/><path d="M9.4 17.2h5.2"/>',
  agents: '<circle cx="9.2" cy="13" r="5.7"/><path d="M7.4 11.6v1.7M10.6 11.3v1.7"/><path d="M14.4 7.6a5.7 5.7 0 0 1 1.5 10.9"/>',
  agent: '<circle cx="12" cy="12" r="7.5"/><path d="M9.8 10.4v2.2M14 10v2.2"/>',
  logbook: '<rect x="5" y="3.5" width="14" height="17" rx="2.5"/><path d="M8.6 3.5v17"/><path d="M11.4 8.6c.8 0 .8-.9 1.6-.9s.8.9 1.6.9.8-.9 1.6-.9"/><path d="M11.4 12.4h4.6M11.4 15.6h3.2"/>',
  trail: '<path d="M4 19.6c2.8 0 3.4-3.6 6.4-3.6s3.6-4.4 6.4-4.4" stroke-dasharray="0.1 2.9"/><path d="M17.6 11.6V4.2"/><path d="M17.6 4.4h3.2l-1 1.3 1 1.3h-3.2"/>',
  boat: '<path d="M3.5 13.6h17l-3 4.4H6.5z"/><path d="M7.2 13.6 12 5.2l4.8 8.4"/><path d="M12 5.2v8.4"/><path d="M3 21c1.5 0 1.5-.8 3-.8s1.5.8 3 .8 1.5-.8 3-.8 1.5.8 3 .8 1.5-.8 3-.8 1.5.8 3 .8"/>',
  anchor: '<circle cx="12" cy="5" r="2"/><path d="M12 7v13"/><path d="M8.6 10.4h6.8"/><path d="M4.8 13.8c.4 3.8 3.3 6.2 7.2 6.2s6.8-2.4 7.2-6.2"/><path d="m3.6 15.2 1.2-1.4 1.6 1.1M20.4 15.2l-1.2-1.4-1.6 1.1"/>',
  bridge: '<path d="M7 4.5v14M17 4.5v14"/><path d="M2.5 9.5C4.6 9.5 6 7 7 4.5c1.6 5 3.2 6.8 5 6.8s3.4-1.8 5-6.8c1 2.5 2.4 5 4.5 5"/><path d="M2.5 14.5h19"/>',
  charter: '<path d="M6.5 4.5h10a2 2 0 0 1 2 2v12"/><path d="M6.5 4.5a2 2 0 0 0-2 2v2h3"/><path d="M7.5 6.5v13a1.5 1.5 0 0 0 1.5 1.5h9.5a1.5 1.5 0 0 0 1.5-1.5v-1h-9.5v1a1.5 1.5 0 0 1-3 0"/><path d="M10.5 10h5M10.5 13h5M10.5 16h3"/>',
  search: '<circle cx="10.6" cy="10.6" r="6.1"/><path d="m19.8 19.8-4.8-4.8"/>',
};

export type BrandIconName = keyof typeof BRAND_ICONS;

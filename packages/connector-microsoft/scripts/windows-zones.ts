/**
 * Writes `src/windows-zones.ts` from Unicode CLDR's `windowsZones.xml`: each
 * Windows time zone name Outlook may give an event, with its primary IANA
 * zone (territory 001). Run it to pick up CLDR's changes:
 *
 *   node scripts/windows-zones.ts
 */
import { writeFileSync } from 'node:fs';

const SOURCE =
  'https://raw.githubusercontent.com/unicode-org/cldr/main/common/supplemental/windowsZones.xml';
const xml = await (await fetch(SOURCE)).text();
const zones = [...xml.matchAll(/<mapZone other="([^"]+)" territory="001" type="([^"\s]+)"\/>/g)]
  .map(([, windows, iana]) => [windows!, iana!] as const)
  .sort(([a], [b]) => a.localeCompare(b));
if (zones.length < 100) throw new Error(`only ${zones.length} zones found in ${SOURCE}`);

const lines = zones.map(
  ([windows, iana]) => `  ${JSON.stringify(windows)}: ${JSON.stringify(iana)},`,
);
writeFileSync(
  new URL('../src/windows-zones.ts', import.meta.url),
  `/**
 * Windows time zone names, as Outlook gives them, and their primary IANA zone
 * (Unicode CLDR \`windowsZones.xml\`, territory 001). Made by
 * \`scripts/windows-zones.ts\`; do not edit by hand.
 */
export const WINDOWS_ZONES: Readonly<Record<string, string>> = {
${lines.join('\n')}
};
`,
);
console.log(`Wrote ${zones.length} zones.`);

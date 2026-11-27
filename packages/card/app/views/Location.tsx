import { useEffect, useState } from "preact/hooks";
import type { ResultData } from "../types.ts";
import { Icon } from "../ui/icons.tsx";
import { brandName } from "../brand.ts";
import { Empty, Heading, Row } from "./common.tsx";
import { ago, format } from "./format.ts";
import { mapImage, type MapImage } from "../map.ts";

// Where the owner's location device was when it answered one read
// (location.read): an Apple Maps image with a pin and a circle as wide as the
// device's accuracy, how long ago it found that position, and links that open
// the point in Google Maps or Apple Maps through the host: one quiet row,
// "Open in  Google Maps  Apple Maps". The links are text only, the names
// spelled as each brand does: neither brand allows its icon here without a
// licence. The service
// signs the image URLs and sends
// them in the result's _meta (CARD_MAP); without them, or if the image does
// not load, the card shows the links alone.

const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : undefined;

export function googleMapsLink(latitude: number, longitude: number) {
  return `https://www.google.com/maps/search/?api=1&query=${latitude.toFixed(6)},${longitude.toFixed(6)}`;
}

export function appleMapsLink(latitude: number, longitude: number) {
  return `https://maps.apple.com/place?coordinate=${latitude.toFixed(6)},${longitude.toFixed(6)}&name=Location`;
}

/** Re-renders every half minute, so "2 minutes ago" stays true while the card is open. */
function useNow() {
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(timer); }, []);
  return now;
}

function LocationMap({map, label}: {map: MapImage; label: string}) {
  const [failed, setFailed] = useState(false);
  if (failed) return null;
  return <picture class="location-map">
    {map.dark && <source srcset={map.dark} media="(prefers-color-scheme: dark)" />}
    <img src={map.light} alt={label} width={400} height={200} onError={() => setFailed(true)} />
  </picture>;
}

export function LocationView({data, owner, openLink}: {data: ResultData; owner?: string; openLink?: (url: string) => void}) {
  const latitude = number(data.latitude), longitude = number(data.longitude);
  if (latitude === undefined || longitude === undefined || Math.abs(latitude) > 90 || Math.abs(longitude) > 180)
    return <Empty title="No location shared" message={`${owner ? owner + '’s' : 'Their'} device did not share a position.`} icon="pin" />;
  const captured = typeof data.captured_at === 'string' && Number.isFinite(Date.parse(data.captured_at)) ? data.captured_at : undefined;
  const map = mapImage(data.map_image);
  const now = useNow();
  const whose = owner ? owner + '’s' : 'their';
  const google = googleMapsLink(latitude, longitude), apple = appleMapsLink(latitude, longitude);
  return <section class="location-view" aria-label="Location">
    <Heading icon="pin" title={`Where ${owner || 'the owner'} is`} />
    {map && <LocationMap map={map} label={`Map of where ${whose} device was, with a circle showing how precise it is`} />}
    {captured && <p class="location-when"><Icon name="clock" size={15} />
      <span>Located <strong>{ago(captured, now)}</strong><small>{format(captured, {day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'})}</small></span></p>}
    {openLink ? <div class="location-links" role="group" aria-label="Open in">
        <span class="location-links-label">Open in</span>
        <button type="button" class="location-link" onClick={() => openLink(google)} aria-label="Open in Google Maps">Google Maps</button>
        <button type="button" class="location-link" onClick={() => openLink(apple)} aria-label="Open in Apple Maps">Apple Maps</button>
      </div>
      : <><Row icon="link" label="View on Google Maps" value={google} /><Row icon="link" label="Open in Apple Maps" value={apple} /></>}
    <p class="sharing-note">Where {whose} device was when it answered. {brandName()} doesn’t keep following it.</p>
  </section>;
}

// The b's eyes as true holes in the b, drawn with fill-rule="evenodd". This
// needs no SVG <mask>: iOS Safari can drop a mask inside an animated or
// composited layer, which left the landing page's floating island without eyes.
import { B, EYES } from "./brand.ts";

type Eye = { x: string; y: string; width: string; height: string; rx: string; transform?: string };

const f = (n: number) => String(Math.round(n * 10) / 10);

// One eye: a capsule, turned when the design gives it a rotation.
function capsule(e: Eye) {
  const x = Number(e.x), y = Number(e.y), w = Number(e.width), h = Number(e.height), r = Number(e.rx);
  const m = /rotate\(\s*(-?[\d.]+)\s+(-?[\d.]+)\s+(-?[\d.]+)\s*\)/.exec(e.transform ?? "");
  const [deg, ox, oy] = m ? [Number(m[1]), Number(m[2]), Number(m[3])] : [0, 0, 0];
  const a = (deg * Math.PI) / 180, cos = Math.cos(a), sin = Math.sin(a);
  const turn = (px: number, py: number) => {
    const dx = px - ox, dy = py - oy;
    return f(ox + dx * cos - dy * sin) + " " + f(oy + dx * sin + dy * cos);
  };
  const cx = x + w / 2, top = y + r, bottom = y + h - r;
  return `M${turn(cx - r, top)}A${r} ${r} 0 0 1 ${turn(cx + r, top)}L${turn(cx + r, bottom)}A${r} ${r} 0 0 1 ${turn(cx - r, bottom)}Z`;
}

/** The filled b with both eyes cut out; draw with fill-rule="evenodd". */
export const B_WITH_EYES = B + (EYES as Eye[]).map(capsule).join("");

// Body parts, sides and plain names for the "Explain to patient" screen. Pure functions: no three.js, no DOM.
//
// Structure ids come from two sources and both spellings are handled: our pipeline ("vertebrae_L1", "rib_left_4",
// "clavicula_left", "carpal_left") and the reference skeleton ("vertebra_l1", "rib_4_left", "scaphoid_left").

export interface Bone {
  id: string
  name: string
  material: string
}

export type Side = 'Right' | 'Both' | 'Left'
export const SIDES: Side[] = ['Right', 'Both', 'Left']

const HAND = 'carpal|phalan[a-z]*_hand|hamate|capitate|lunate|pisiform|scaphoid|trapezi|trapezoid|triquetrum'
const FOOT = 'tarsal|phalan[a-z]*_(foot|feet)|calcaneus|cuboid|cuneiform|navicular|talus'

interface PartRule {
  name: string
  /** bones shown */
  show: RegExp
  /** bones the camera frames; without one of them in the scan the part is not offered */
  frame: RegExp
  /** how much more than the framed bones to show */
  pad: number
}

export const WHOLE = 'Whole scan'

const RULES: PartRule[] = [
  { name: 'Head and neck', show: /skull|mandible|vertebrae?_c\d/i, frame: /skull|mandible/i, pad: 1.05 },
  { name: 'Spine', show: /vertebra|sacrum/i, frame: /vertebra|sacrum/i, pad: 1 },
  { name: 'Chest', show: /(^|_)rib_|sternum|costal|clavic|vertebrae?_t\d/i, frame: /(^|_)rib_|sternum/i, pad: 1.05 },
  { name: 'Shoulder', show: /clavic|scapula|humerus/i, frame: /scapula|clavic/i, pad: 1.05 },
  { name: 'Hand', show: new RegExp(`${HAND}|radius|ulna`, 'i'), frame: new RegExp(HAND, 'i'), pad: 1.05 },
  { name: 'Hip', show: /(^|_)hip_|sacrum|femur/i, frame: /(^|_)hip_/i, pad: 1.25 },
  { name: 'Knee', show: /femur|tibia|fibula|patella/i, frame: /patella/i, pad: 3.4 },
  { name: 'Foot', show: new RegExp(`${FOOT}|tibia|fibula`, 'i'), frame: new RegExp(FOOT, 'i'), pad: 1.05 },
]

export function sideOf(id: string): 'Left' | 'Right' | null {
  const m = id.match(/(?:^|_)(left|right)(?:_|$)/i)
  return m ? (m[1].toLowerCase() === 'left' ? 'Left' : 'Right') : null
}

const onSide = (id: string, side: Side) => side === 'Both' || sideOf(id) === null || sideOf(id) === side

/** The structures this screen shows: the bones; a scan without any shows everything except the body surface. */
export function shownStructures<T extends Bone>(all: T[]): T[] {
  const bones = all.filter((s) => s.material === 'bone')
  return bones.length ? bones : all.filter((s) => !/^(body_|skin|subcutaneous_fat|torso_fat)/.test(s.id))
}

/** Parts to offer for this scan, the whole scan first. */
export function partsIn(ids: string[]): string[] {
  return [WHOLE, ...RULES.filter((r) => ids.some((id) => r.frame.test(id))).map((r) => r.name)]
}

/** The ids shown for a part and side, the ids the camera frames, and the extra room around them. */
export function select(ids: string[], part: string, side: Side): { show: string[]; frame: string[]; pad: number } {
  const here = ids.filter((id) => onSide(id, side))
  const r = RULES.find((x) => x.name === part)
  if (!r) return { show: here, frame: here, pad: 1 }
  const show = here.filter((id) => r.show.test(id))
  const frame = here.filter((id) => r.frame.test(id))
  return { show, frame: frame.length ? frame : show, pad: frame.length ? r.pad : 1 }
}

/** Sides to offer: a choice only when the part's own bones are in the scan on both sides. */
export function sidesIn(ids: string[], part: string): Side[] {
  const { frame } = select(ids, part, 'Both')
  const has = new Set(frame.map(sideOf))
  return has.has('Left') && has.has('Right') ? SIDES : ['Both']
}

export function partTitle(part: string, side: Side): string {
  return side === 'Both' || part === WHOLE ? part : `${side} ${part.toLowerCase()}`
}

const PLAIN: [RegExp, string][] = [
  [/^femur$/, 'Thigh bone'],
  [/^tibia$/, 'Shin bone'],
  [/^fibula$/, 'Calf bone'],
  [/^patella$/, 'Kneecap'],
  [/^hip$/, 'Hip bone'],
  [/^sacrum$/, 'Base of the spine'],
  [/^clavic(le|ula)$/, 'Collarbone'],
  [/^scapula$/, 'Shoulder blade'],
  [/^humerus$/, 'Upper arm bone'],
  [/^radius$/, 'Forearm bone, thumb side'],
  [/^ulna$/, 'Forearm bone, little finger side'],
  [/^sternum$/, 'Breastbone'],
  [/^calcaneus$/, 'Heel bone'],
  [/^talus$/, 'Ankle bone'],
  [/^(skull_)?mandible$/, 'Lower jaw'],
  [/^skull$/, 'Skull'],
  [/^skull_cranial_maxilla$/, 'Skull and upper jaw'],
]

/** A name a patient understands, with the medical name in brackets when they differ. */
export function plainName(b: Pick<Bone, 'id' | 'name'>): string {
  const side = sideOf(b.id)
  const key = b.id.toLowerCase().replace(/(^|_)(left|right)(?=_|$)/, '').replace(/^_/, '')
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1)
  const withSide = (s: string) => (side ? `${side} ${s.charAt(0).toLowerCase()}${s.slice(1)}` : s)
  const v = key.match(/^vertebrae?_([a-z])(\d+)$/)
  if (v) return `Spine bone ${v[1].toUpperCase()}${v[2]}`
  const rib = key.match(/^rib_(\d+)$/)
  if (rib) return withSide(`Rib ${rib[1]}`)
  const plain = PLAIN.find(([re]) => re.test(key))?.[1]
  const medical = key.replace(/^skull_/, '').replaceAll('_', ' ')
  if (plain) return plain.toLowerCase().includes(medical) ? withSide(plain) : `${withSide(plain)} (${medical})`
  // not a bone we have a plain word for: the result's own readable name, when it has one
  return b.name && b.name !== b.id ? b.name : withSide(cap(medical))
}

// CT display windows (Hounsfield units). Standard radiology display settings,
// used here only to make structures easier to see.
export type HuPresetName = 'soft' | 'bone' | 'lung' | 'angio' | 'metal'
/** `auto`: the data-driven window from the result (non-HU images such as MR). */
export type PresetName = HuPresetName | 'auto' | 'custom'

export interface WindowState {
  centre: number
  width: number
  preset: PresetName
}

export const WINDOW_PRESETS: { name: HuPresetName; label: string; centre: number; width: number }[] = [
  { name: 'soft', label: 'Soft tissue', centre: 40, width: 400 },
  { name: 'bone', label: 'Bone', centre: 500, width: 2000 },
  { name: 'lung', label: 'Lung', centre: -600, width: 1500 },
  { name: 'angio', label: 'Vessels', centre: 170, width: 600 },
  // wide window so dense metal (implants, screws, plates) is not one flat white blob: -1000 to 3000 HU
  { name: 'metal', label: 'Metal / hardware', centre: 1000, width: 4000 },
]

export function preset(name: HuPresetName): WindowState {
  const p = WINDOW_PRESETS.find((x) => x.name === name)!
  return { centre: p.centre, width: p.width, preset: name }
}

/** Window from a low/high display range (no HU meaning). */
export function rangeWindow(r: { low: number; high: number }): WindowState {
  return { centre: (r.low + r.high) / 2, width: r.high - r.low, preset: 'auto' }
}

/**
 * Volume-render presets (CT only). Voxels below `centre - width / 2` HU are transparent and opacity ramps up
 * across the window, so "Bone" keeps only dense bone and "Soft tissue" starts at the fat and skin surface.
 * "Metal / hardware" starts at 2000 HU, above dense cortical bone, so mainly implants and other hardware remain.
 */
export type VolumePresetName = 'bone' | 'soft' | 'metal'

export const VOLUME_PRESETS: { name: VolumePresetName; label: string; centre: number; width: number; colormap: string }[] = [
  { name: 'bone', label: 'Bone', centre: 550, width: 900, colormap: 'ctv_bone' },
  { name: 'soft', label: 'Soft tissue', centre: 75, width: 450, colormap: 'ctv_soft' },
  // 2000 to 3200 HU; many scanners clip at 3071 HU, so the top of the ramp stays reachable
  { name: 'metal', label: 'Metal / hardware', centre: 2600, width: 1200, colormap: 'ctv_metal' },
]

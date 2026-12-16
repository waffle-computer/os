/** Opt-in E2E modes selected with `WAFFLE_E2E_GPU`. The default run uses neither. */
export const E2eGpuMode = {
  Hardware: 'hardware',
} as const

/** Specs tagged with this run only in the hardware project. */
export const HARDWARE_GPU_TAG = '@hardware-gpu'

export const HARDWARE_GPU_PROJECT = 'chromium-hw'

const COMMON_HARDWARE_ARGS = ['--enable-unsafe-webgpu', '--ignore-gpu-blocklist']

/**
 * Chromium flags that expose the machine's real WebGPU adapter to pages and Workers in headless
 * mode: Vulkan through ANGLE on Linux (NVIDIA, AMD, Intel ICDs), Metal on macOS.
 */
export function hardwareWebGpuArgs(platform: NodeJS.Platform): readonly string[] {
  if (platform === 'darwin') return COMMON_HARDWARE_ARGS.concat(['--use-angle=metal'])
  return COMMON_HARDWARE_ARGS.concat(['--enable-features=Vulkan', '--use-angle=vulkan'])
}

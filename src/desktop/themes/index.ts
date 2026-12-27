import { theme, type Theme } from './gallery'
import tokyoNight from './palettes/tokyo-night/colors.toml?raw'
import everforest from './palettes/everforest/colors.toml?raw'
import gruvbox from './palettes/gruvbox/colors.toml?raw'
import nord from './palettes/nord/colors.toml?raw'
import afterglow from './palettes/afterglow/colors.toml?raw'
import andurilBluechip from './palettes/anduril-bluechip/colors.toml?raw'
import catppuccin from './palettes/catppuccin/colors.toml?raw'
import catppuccinLatte from './palettes/catppuccin-latte/colors.toml?raw'
import ethereal from './palettes/ethereal/colors.toml?raw'
import flexokiLight from './palettes/flexoki-light/colors.toml?raw'
import hackerman from './palettes/hackerman/colors.toml?raw'
import jadeHorse from './palettes/jade-horse/colors.toml?raw'
import kanagawa from './palettes/kanagawa/colors.toml?raw'
import lastHorizon from './palettes/last-horizon/colors.toml?raw'
import lumon from './palettes/lumon/colors.toml?raw'
import lupine from './palettes/lupine/colors.toml?raw'
import matteBlack from './palettes/matte-black/colors.toml?raw'
import miasma from './palettes/miasma/colors.toml?raw'
import ristretto from './palettes/ristretto/colors.toml?raw'
import rosePine from './palettes/rose-pine/colors.toml?raw'
import solitude from './palettes/solitude/colors.toml?raw'
import starship from './palettes/starship/colors.toml?raw'
import vantablack from './palettes/vantablack/colors.toml?raw'
import white from './palettes/white/colors.toml?raw'

export type { Theme, Wallpaper } from './gallery'

export const themes: readonly [Theme, ...Theme[]] = Object.freeze([
  theme(
    'tokyo-night',
    'Tokyo Night',
    tokyoNight,
    ['0-liftoff.webp', '1-winding-road.webp', '4-sunset-lake.webp', '6-oma-cityscape.jpg'],
    ['3-swirl-buck.webp', '5-omakub.webp'],
  ),
  theme(
    'everforest',
    'Everforest',
    everforest,
    ['1-the-cedar-path.webp', '3-the-valley-cabin.webp'],
    ['2-the-basalt-ravine.webp'],
  ),
  theme(
    'gruvbox',
    'Gruvbox',
    gruvbox,
    ['1-the-backwater.jpg', '2-rain-in-an-oak-forest.webp'],
    ['3-ordrup-krat.webp', '4-february-fill-dyke.webp', '5-november-morning.webp'],
  ),
  theme(
    'nord',
    'Nord',
    nord,
    ['1-rooftop-view.webp', '2-station-platform.webp'],
    ['0-city-view.webp'],
  ),
  theme(
    'afterglow',
    'Afterglow',
    afterglow,
    [],
    [
      '0-the-forgotten-boat.webp',
      '1-the-whale.webp',
      '2-the-glasshouse.webp',
      '3-the-canyon.webp',
      '4-the-observatory.webp',
    ],
  ),
  theme(
    'anduril-bluechip',
    'Anduril Bluechip',
    andurilBluechip,
    [],
    ['1-fury.jpg', '2-old-glory.jpg', '3-mojave.jpg'],
  ),
  theme(
    'catppuccin',
    'Catppuccin',
    catppuccin,
    [],
    ['1-totoro.webp', '2-waves.webp', '3-blue-eye.webp'],
  ),
  theme(
    'catppuccin-latte',
    'Catppuccin Latte',
    catppuccinLatte,
    [],
    [
      '1-color-fade.webp',
      '2-satin-ribbon.webp',
      '3-frosted-veils.webp',
      '4-pastel-contours.webp',
      '5-petal-bloom.webp',
    ],
  ),
  theme(
    'ethereal',
    'Ethereal',
    ethereal,
    [],
    ['1-cosmic.webp', '2-roadster-starlight.webp', '3-carina-nebula.webp', '4-orion-nebula.webp'],
  ),
  theme(
    'flexoki-light',
    'Flexoki Light',
    flexokiLight,
    [],
    ['1-ink-orbit.webp', '2-arch-horizon.webp', '3-prism-eclipse.webp'],
  ),
  theme(
    'hackerman',
    'Hackerman',
    hackerman,
    [],
    ['1-synth-scape.jpg', '2-vector-city-highway.webp', '3-data-monolith.webp'],
  ),
  theme(
    'jade-horse',
    'Jade Horse',
    jadeHorse,
    [],
    ['01-carved-jade-horse.webp', '02-mountain-horses.webp', '03-ink-horse.webp'],
  ),
  theme('kanagawa', 'Kanagawa', kanagawa, [], ['1-kanagawa.jpg', '2-red-fuji.webp']),
  theme(
    'last-horizon',
    'Last Horizon',
    lastHorizon,
    [],
    ['1-eyes-wide.webp', '2-orbital-cupola.webp', '3-night-watch-bridge.webp'],
  ),
  theme(
    'lumon',
    'Lumon',
    lumon,
    [],
    [
      '01-united-in-severance.webp',
      '02-severed-corridor.webp',
      '03-elevator-threshold.webp',
      '04-subterranean-atrium.webp',
    ],
  ),
  theme(
    'lupine',
    'Lupine',
    lupine,
    [],
    [
      '01-cherry-blossom-bokeh.webp',
      '02-cherry-blossom-white.webp',
      '04-elegant-blue-wave.webp',
      '05-abstract-wave.webp',
    ],
  ),
  theme(
    'matte-black',
    'Matte Black',
    matteBlack,
    [],
    ['0-ship-at-sea.jpg', '2-cliffside-lighthouse.webp', '3-abyssal-leviathan.webp'],
  ),
  theme('miasma', 'Miasma', miasma, [], ['01-nature-of-fear.webp', '02-crowned.webp']),
  theme(
    'ristretto',
    'Ristretto',
    ristretto,
    [],
    ['0-launch.webp', '1-color-curves.webp', '3-industrial-moon.webp'],
  ),
  theme(
    'rose-pine',
    'Rosé Pine',
    rosePine,
    [],
    [
      '1-misty-mountain-valley.webp',
      '2-pine-rose-canopy.webp',
      '3-dawn-lake-boats.webp',
      '4-morning-cranes.webp',
      '5-koi-lotus-pond.webp',
    ],
  ),
  theme(
    'solitude',
    'Solitude',
    solitude,
    [],
    ['1-on-pole.webp', '2-wreakage.webp', '3-climb.jpg', '4-ether.webp', '5-eyed.jpg'],
  ),
  theme(
    'starship',
    'Starship',
    starship,
    [],
    ['1-starbase.webp', '2-flight14-dawn.webp', '3-engine-cluster.webp', '4-morning-pad.webp'],
  ),
  theme(
    'vantablack',
    'Vantablack',
    vantablack,
    [],
    ['0-dot-hands.webp', '1-twisted-stairs.webp', '2-layers-deep.webp', '3-layers-stacked.webp'],
  ),
  theme('white', 'White', white, [], ['1-white.webp', '2-white.webp', '3-white.webp']),
] as const)

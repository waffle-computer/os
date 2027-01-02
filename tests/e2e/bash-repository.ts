import type { Fixture } from './workspace'

export async function orchard({ runtime }: Fixture) {
  const fs = runtime.filesystem
  const dir = '/home/user/orchard'
  await fs.mkdirp(dir + '/.git/refs/heads')
  await fs.writeFile(dir + '/.git/config', '[core]\nrepositoryformatversion = 0\n')
  await fs.writeFile(dir + '/.git/HEAD', 'ref: refs/heads/apples\n')
  await fs.mkdirp(dir + '/src1')
  await fs.mkdirp(dir + '/src2')
  await fs.writeFile(dir + '/fruit', 'apple')
}

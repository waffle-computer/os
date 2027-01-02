import Download from '@lucide/solid/icons/download'
import FileText from '@lucide/solid/icons/file-text'
import Folder from '@lucide/solid/icons/folder'
import FolderCode from '@lucide/solid/icons/folder-code'
import FolderGit2 from '@lucide/solid/icons/folder-git-2'
import House from '@lucide/solid/icons/house'
import Image from '@lucide/solid/icons/image'
import { HOME_PATH } from '../../../session/home/files'

export function placeIcon(path: string) {
  const size = 17
  switch (path) {
    case HOME_PATH:
      return <House size={size} />
    case '~/Projects':
      return <FolderCode size={size} />
    case '~/Documents':
      return <FileText size={size} />
    case '~/Downloads':
      return <Download size={size} />
    case '~/Pictures':
      return <Image size={size} />
    default:
      return path.startsWith('~/Projects/') ? <FolderGit2 size={size} /> : <Folder size={size} />
  }
}
